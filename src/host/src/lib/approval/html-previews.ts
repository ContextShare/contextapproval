import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  approvalUpload, type ApprovalFolder, type ApprovalFolderData, type ApprovalFolderQuery,
  type DemoReference, type PreviewDocument,
} from '@/lib/artifact-preview';
import { componentAvailable, componentEnabled } from '@/lib/component-settings';
import { oidcMember } from '@/lib/oidc-access';
import { visibleSessionsFilter } from '@/lib/session-access';
import type { Owner } from '@/lib/session-health/evidence';
import { approvalComponent, ApprovalError } from './component';
import type { PluginRequest } from './contract';
import { digest, ownedQuestions, type Tx } from './store';

type Submission = Extract<PluginRequest,{action:'create'|'revise'}>;
type Page = {option_id:string; html:string; asset_id:string; sha256:string};
const next = (b: Submission) => b.action === 'create' ? 1 : b.revision+1;
const hash = (html: string) => createHash('sha256').update(html,'utf8').digest('hex');
const invalid = () => new ApprovalError('INVALID_PREVIEW',400);
const unavailable = () => new ApprovalError('DEMO_UNAVAILABLE',409,
  'The selected demo revision is unavailable in this task. Check Artifacts and the file version.');

// Separate immutable approval uploads from editable task files. Neither
// the asset ID nor any filename or path is chosen by the sending device.
function previewId(id: string, revision: number, option: string, sha256: string) {
  const bytes = Buffer.from(digest(['pcp.approval.html.v1',id.toLowerCase(),revision,option,sha256]),'hex').subarray(0,16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

// Check every submission, including a lost create/revise response. The
// question comparison alone would miss changed or omitted upload bytes.
export function validatePreviews(b: Submission) {
  const pages = new Map<string,Page>();
  let total = 0;
  for (const {option_id,html} of b.previews ?? []) {
    const size = Buffer.byteLength(html,'utf8');
    total += size;
    const pin = b.question.options.find(o => o.id === option_id)?.demo;
    if (pages.has(option_id) || size > 16384 || total > 40960 || !pin || pin.version !== 1 ||
        pin.sha256 !== hash(html) || pin.asset_id !== previewId(b.id,next(b),option_id,pin.sha256)) throw invalid();
    pages.set(option_id,{option_id,html,asset_id:pin.asset_id,sha256:pin.sha256});
  }
  for (const {id,demo} of b.question.options) {
    if (!demo || !approvalUpload(demo) || pages.has(id)) continue;
    if (demo.asset_id === previewId(b.id,next(b),id,demo.sha256)) throw invalid();
  }
  return pages;
}

// Session projects and historical pins always require the original owner.
// New task links keep their ownership class even if the project later changes.
const historyPin = sql`(jsonb_path_query_first(q.history,'$[*].preview_project_id') #>> '{}')`;
const folderProject = sql`coalesce(q.project_id,${historyPin},a.project_id)`;
const hasPages = sql`EXISTS (SELECT FROM approval_html_previews h WHERE h.approval_id=q.id)`;
type Candidate = {id: string; name: string; legacy_unowned: boolean};

function unownedProject(admin: boolean) {
  return sql`(p.owner_user_id IS NULL AND ${admin} AND u.is_admin AND ${oidcMember({strict:true})})`;
}

function folderScope(admin: boolean) {
  return sql`
    ${ownedQuestions()}
    LEFT JOIN approval_preview_projects a ON a.approval_id=q.id
      AND q.project_id IS NULL AND ${historyPin} IS NULL
    LEFT JOIN LATERAL (
      SELECT p.id,p.display_name FROM projects p
      WHERE p.id=${folderProject} AND NOT p.archived
        AND CASE WHEN a.legacy_unowned THEN ${unownedProject(admin)} ELSE p.owner_user_id=q.owner_id END
        AND (q.project_id IS NOT NULL OR EXISTS (SELECT FROM task_projects tp
          WHERE tp.task_id=q.task_id AND tp.project_id=p.id FOR SHARE OF tp))
      FOR SHARE OF p
    ) p ON true`;
}

// Check ambiguity across all explicit links before considering access. The
// caller locks the task, so a board edit cannot replace the chosen primary.
async function taskProject(tx: Tx, owner: string, task: string, admin: boolean) {
  const [candidate,second] = await tx.execute<{project_id:string;is_primary:boolean}>(sql`
    SELECT project_id,is_primary FROM task_projects WHERE task_id=${task}
    ORDER BY is_primary DESC,project_id LIMIT 2 FOR SHARE`);
  if (!candidate || (second && (!candidate.is_primary || second.is_primary))) return;
  const [project] = await tx.execute<Candidate>(sql`
    SELECT p.id,p.display_name AS name,p.owner_user_id IS NULL AS legacy_unowned
    FROM projects p JOIN users u ON u.id=${owner}
    WHERE p.id=${candidate.project_id} AND NOT p.archived
      AND (p.owner_user_id=u.id OR ${unownedProject(admin)})
    FOR SHARE OF p,u`);
  return project;
}

async function attachProject(tx: Tx, approval: string, project: Candidate) {
  await tx.execute(sql`INSERT INTO approval_preview_projects(approval_id,project_id,legacy_unowned)
    VALUES (${approval},${project.id},${project.legacy_unowned})`);
}

async function uploadProject(tx: Tx, owner: string, b: Submission) {
  // The writer holds the task, user and question locks. Resolve its owner's
  // current admin role from the database, never from the plugin request.
  const [folder] = await tx.execute<{project_id:string | null;has_pages:boolean}>(sql`
    SELECT p.id AS project_id,${hasPages} AS has_pages ${folderScope(true)}
    WHERE q.id=${b.id} AND q.owner_id=${owner} AND q.task_id=${b.task_id}
      AND (${folderProject} IS NULL OR p.id IS NOT NULL)`);
  if (!folder) throw unavailable();
  // Earlier task-only folders can only be linked by explicit owner action.
  if (!folder.has_pages && folder.project_id === null) return taskProject(tx,owner,b.task_id,true);
}

// Run only after reserving the approval or locking the live clarification.
// Roll back every page together with the question if any reference fails.
export async function storeDemos(tx: Tx, owner: string, b: Submission, pages: Map<string,Page>) {
  const refs = b.question.options.flatMap(({demo,id}) => demo && !pages.has(id) ? [{...demo,option_id:id}] : []);
  if (!refs.length && !pages.size) return;
  if (!await componentEnabled('contextartifacts',owner,tx)) throw unavailable();
  let previewProject: Candidate | undefined;
  if (pages.size || refs.some(approvalUpload)) {
    if (b.action === 'create' && !b.capabilities.includes('decision.wait.v1')) throw unavailable();
    previewProject = await uploadProject(tx,owner,b);
  }
  // An unchanged pin may come from an earlier revision of this exact
  // approval and option. A different branch request has a fresh ID.
  if (refs.length) {
    const [unknown] = await tx.execute(sql`
      SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(refs)}::jsonb)
        AS r(asset_id uuid,version integer,sha256 text,option_id text)
      WHERE CASE WHEN substr(r.asset_id::text,15,1)='8' THEN NOT EXISTS (
        SELECT FROM approval_html_previews h
        WHERE h.approval_id=${b.id} AND h.revision<${next(b)} AND h.option_id=r.option_id
          AND h.asset_id=r.asset_id AND r.version=1 AND h.sha256=r.sha256
      ) ELSE NOT EXISTS (
        SELECT FROM task_assets f JOIN task_asset_versions v ON v.asset_id=f.id
        WHERE f.owner_user_id=${owner} AND f.task_id=${b.task_id} AND (lower(f.name) LIKE '%.json' OR lower(f.name) LIKE '%.html')
          AND f.id=r.asset_id AND v.version=r.version AND v.sha256=r.sha256 AND v.size_bytes>0
      ) END LIMIT 1`);
    if (unknown) throw unavailable();
  }
  if (pages.size) await tx.execute(sql`
    INSERT INTO approval_html_previews(approval_id,revision,option_id,asset_id,sha256,html)
    SELECT ${b.id},${next(b)},option_id,asset_id,sha256,html
    FROM jsonb_to_recordset(${JSON.stringify([...pages.values()])}::jsonb)
      AS page(option_id text,asset_id uuid,sha256 text,html text)`);
  if (previewProject) await attachProject(tx,b.id,previewProject);
}

// The Artifacts route also checks and locks the signed-in browser and its
// preferences. A project move, transfer or archive hides the old folder.
function browserAccess(actor: Owner) {
  return sql`q.owner_id=${actor.userId}
      AND u.component_preferences->'contextapproval' IS DISTINCT FROM 'false'::jsonb
      AND u.component_preferences->'contextartifacts' IS DISTINCT FROM 'false'::jsonb
      AND (${visibleSessionsFilter(actor) ?? sql`true`})`;
}

function accessible(actor: Owner) {
  return sql`${folderScope(actor.isAdmin)}
    WHERE ${browserAccess(actor)} AND (${folderProject} IS NULL OR p.id IS NOT NULL)`;
}

// The Artifacts POST handler authenticates the browser and checks CSRF.
// Lock before reading the association in a fresh statement. Concurrent
// retries can observe the winner, but can never replace it or edit history.
export async function pinApprovalFolder(tx: Tx, actor: Owner, approval: string, project: string): Promise<ApprovalFolderData | null> {
  if (!approvalComponent().enabled || !componentAvailable('contextartifacts')) return null;
  const [locked] = await tx.execute<{task_id:string}>(sql`
    SELECT q.task_id ${ownedQuestions()}
    WHERE ${browserAccess(actor)} AND ${oidcMember({strict:true})} AND q.id=${approval}::uuid
      AND q.project_id IS NULL AND ${historyPin} IS NULL AND ${hasPages}
    FOR SHARE OF sessions,t,u FOR UPDATE OF q`);
  if (!locked) return null;
  const [existing] = await tx.execute<{project_id:string}>(sql`
    SELECT project_id FROM approval_preview_projects WHERE approval_id=${approval}::uuid`);
  if (existing) {
    if (existing.project_id !== project) return null;
  } else {
    const chosen = await taskProject(tx,actor.userId,locked.task_id,actor.isAdmin);
    if (!chosen || chosen.id !== project) return null;
    await attachProject(tx,approval,chosen);
  }
  return approvalFolders(tx,actor,{approval,page:1});
}

const filename = (revision: number, option: string) => 'revision-' + revision + '-' + option + '.html';

export async function readApprovalPreview(tx: Tx, actor: Owner, approval: string, task: string,
  pin: DemoReference): Promise<PreviewDocument | null> {
  if (!approvalComponent().enabled || !approvalUpload(pin) || pin.version !== 1) return null;
  const [row] = await tx.execute<{revision:number; option_id:string; html:string}>(sql`
    SELECT h.revision,h.option_id,h.html FROM approval_html_previews h
    WHERE h.approval_id=${approval}::uuid AND h.asset_id=${pin.asset_id}::uuid AND h.sha256=${pin.sha256}
      AND EXISTS (SELECT 1 ${accessible(actor)}
        AND q.id=h.approval_id AND q.task_id=${task}
        AND q.history @> jsonb_build_array(jsonb_build_object('revision',h.revision,'question',
          jsonb_build_object('options',jsonb_build_array(jsonb_build_object('id',h.option_id,'demo',${JSON.stringify(pin)}::jsonb)))))
        FOR SHARE OF sessions,q,t,u)
    FOR SHARE OF h`);
  if (!row || hash(row.html) !== pin.sha256 ||
      previewId(approval,row.revision,row.option_id,pin.sha256) !== pin.asset_id) return null;
  return {file:{id:pin.asset_id,name:filename(row.revision,row.option_id),version:1,sha256:pin.sha256},content:row.html};
}

// Only metadata goes to folder listings. Opening a page issues a separate
// owner-authorized request requiring the exact task, approval and digest.
export async function approvalFolders(tx: Tx, actor: Owner, query: ApprovalFolderQuery): Promise<ApprovalFolderData | null> {
  if (!approvalComponent().enabled) return null;
  const fields = sql`q.id,q.question->>'title' AS title,q.task_id,t.title AS task_title,
    p.id AS project_id,p.display_name AS project_name,
    (SELECT count(*)::int FROM approval_html_previews h WHERE h.approval_id=q.id) AS file_count`;
  if (query.approval) {
    const [folder] = await tx.execute<ApprovalFolder>(sql`SELECT ${fields} ${accessible(actor)}
      AND q.id=${query.approval}::uuid FOR SHARE OF sessions,q,t,u`);
    if (!folder?.file_count) return null;
    if (folder.project_id === null) {
      const project = await taskProject(tx,actor.userId,folder.task_id,actor.isAdmin);
      if (project) folder.pin_project = {id:project.id,name:project.name};
    }
    const rows = await tx.execute<{
      revision:number; label:string; option_id:string; asset_id:string; sha256:string; size:number;
    }>(sql`
      SELECT h.revision,coalesce(e->>'revision_label',h.revision::text) AS label,
        h.option_id,h.asset_id,h.sha256,octet_length(h.html) AS size
      FROM approval_questions q JOIN approval_html_previews h ON h.approval_id=q.id
      CROSS JOIN LATERAL jsonb_array_elements(q.history) e
      WHERE q.id=${folder.id} AND e->>'revision'=h.revision::text AND e->>'action' IN ('create','revise')
      ORDER BY h.revision DESC,h.option_id`);
    return {folder,files:rows.map(({revision,label,option_id,asset_id,sha256,size}) => ({
      name:filename(revision,option_id),revision,label,option_id,size,pin:{asset_id,version:1,sha256},
    }))};
  }
  const limit = 20;
  const [result] = await tx.execute<{data:ApprovalFolderData}>(sql`
    WITH folders AS (SELECT ${fields},q.updated_at ${accessible(actor)}
      AND ${hasPages}
      ${query.project ? sql`AND p.id=${query.project}` : sql``}
      ${query.task ? sql`AND q.task_id=${query.task}` : sql``}),
    bounds AS (SELECT count(*) AS total,
      least(${query.page}::int,greatest(1,ceil(count(*)::numeric/${limit})))::int AS page FROM folders),
    shown AS (SELECT * FROM folders ORDER BY updated_at DESC,id LIMIT ${limit}
      OFFSET (SELECT (page-1)::bigint*${limit} FROM bounds))
    SELECT jsonb_build_object('total',total,'page',page,'limit',${limit}::int,
      'folders',coalesce((SELECT jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY updated_at DESC,id) FROM shown s),'[]'))
      AS data FROM bounds`);
  return result.data;
}
