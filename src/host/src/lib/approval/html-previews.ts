import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import {
  approvalUpload, type ApprovalFolder, type ApprovalFolderData, type ApprovalFolderQuery,
  type DemoReference, type PreviewDocument,
} from '@/lib/artifact-preview';
import { componentEnabled } from '@/lib/component-settings';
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

// The immutable first upload records a private task-project pin. The
// question's own project always stays equal to the writer session's project.
const taskPin = sql`(jsonb_path_query_first(q.history,'$[*].preview_project_id') #>> '{}')`;
const folderProject = sql`coalesce(q.project_id,${taskPin})`;

// Require ownership even for an administrator. A task-derived project must
// still be linked, but a later change of primary cannot move this folder.
function activeProject(owner: SQL, task: SQL, id: SQL, fromSession: SQL) {
  return sql`SELECT p.id,p.display_name FROM projects p
    WHERE p.id=${id} AND p.owner_user_id=${owner} AND NOT p.archived
      AND (${fromSession} OR EXISTS (SELECT FROM task_projects tp
        WHERE tp.task_id=${task} AND tp.project_id=p.id FOR SHARE OF tp))
    FOR SHARE OF p`;
}

async function uploadProject(tx: Tx, owner: string, project: string | null, b: Submission) {
  // The writer already holds the task and question locks. An earlier page
  // without a pin is a task-only folder, including on older installations.
  const [folder] = project === null && b.action === 'revise'
    ? await tx.execute<{project_id:string | null}>(sql`SELECT ${taskPin} AS project_id
      FROM approval_questions q WHERE q.id=${b.id}
        AND EXISTS (SELECT FROM approval_html_previews h WHERE h.approval_id=q.id)`)
    : [];
  const first = project === null && !folder;
  let id = project ?? folder?.project_id;
  if (first) {
    // Check ambiguity across all explicit links before considering access.
    const [candidate,second] = await tx.execute<{project_id:string;is_primary:boolean}>(sql`
      SELECT project_id,is_primary FROM task_projects WHERE task_id=${b.task_id}
      ORDER BY is_primary DESC,project_id LIMIT 2 FOR SHARE`);
    if (!candidate || (second && (!candidate.is_primary || second.is_primary))) return;
    id = candidate.project_id;
  }
  if (id == null) return;
  const [valid] = await tx.execute(activeProject(sql`${owner}`,sql`${b.task_id}`,sql`${id}`,sql`${project !== null}`));
  if (!valid && !first) throw unavailable();
  if (first && valid) return id;
}

// Run only after reserving the approval or locking the live clarification.
// Roll back every page together with the question if any reference fails.
export async function storeDemos(tx: Tx, owner: string, project: string | null, b: Submission, pages: Map<string,Page>) {
  const refs = b.question.options.flatMap(({demo,id}) => demo && !pages.has(id) ? [{...demo,option_id:id}] : []);
  if (!refs.length && !pages.size) return;
  if (!await componentEnabled('contextartifacts',owner,tx)) throw unavailable();
  let previewProject: string | undefined;
  if (pages.size || refs.some(approvalUpload)) {
    if (b.action === 'create' && !b.capabilities.includes('decision.wait.v1')) throw unavailable();
    previewProject = await uploadProject(tx,owner,project,b);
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
  return previewProject;
}

// The Artifacts route also checks and locks the signed-in browser and its
// preferences. A project move, transfer or archive hides the old folder.
function accessible(actor: Owner) {
  return sql`
    ${ownedQuestions()}
    LEFT JOIN LATERAL (${activeProject(sql`q.owner_id`,sql`q.task_id`,folderProject,sql`q.project_id IS NOT NULL`)}) p ON true
    WHERE q.owner_id=${actor.userId} AND (${folderProject} IS NULL OR p.id IS NOT NULL)
      AND u.component_preferences->'contextapproval' IS DISTINCT FROM 'false'::jsonb
      AND u.component_preferences->'contextartifacts' IS DISTINCT FROM 'false'::jsonb
      AND (${visibleSessionsFilter(actor) ?? sql`true`})`;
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
      AND EXISTS (SELECT 1 FROM approval_html_previews h WHERE h.approval_id=q.id)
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
