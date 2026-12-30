import { isDeepStrictEqual } from 'node:util';
import { sql } from 'drizzle-orm';
import { resolveBinding } from '../session-binding';
import { accountDevice, type Connection } from '../plugin-auth';
import { pluginConfigSchema } from '../plugin-contract';
import { verifySessionWriterLock } from '../session-writer-lock';
import { ApprovalError } from './component';
import { answerAutomatically } from './reviewer';
import { closedState, digest, item, rows, save, type Row, type Tx } from './store';
import type { PluginRequest } from './contract';
import { storeDemos, validatePreviews } from './html-previews';
import { canBranchFrom, requestedSource, revisions } from './revisions';

const denied = () => new ApprovalError('NOT_BOUND_TO_WAITER', 403);

const lineage = (row: Row) => row.history[0]?.lineage ?? digest(row.id);

async function nextLabel(tx: Tx, root: string, parent: string) {
  const [counter] = await tx.execute<{n:string}>(sql`
    INSERT INTO approval_branch_numbers(branch_key,last_number)
      VALUES (decode(${digest([root, parent])},'hex'),1)
    ON CONFLICT (branch_key) DO UPDATE SET last_number=approval_branch_numbers.last_number+1
    RETURNING last_number::text AS n`);
  return parent + '.' + counter.n;
}

// An earlier request can supply lineage, never authority or an answer.
// Recheck the source binding even on a lost create reply. Do not send a
// different session's question, history or ID to the new waiter.
async function branchSource(tx: Tx, owner: string, task: string, id: string, revision: number) {
  const [row] = await rows(tx, owner, sql`q.id=${id} AND q.task_id=${task}`, undefined, 'share');
  const snapshot = row && closedState(row) && revisions(row).find(r => r.revision === revision);
  if (!snapshot || !canBranchFrom(snapshot.label)) throw new ApprovalError('BRANCH_SOURCE_UNAVAILABLE', 409,
    'Choose a closed question and revision from this task.');
  return {lineage: lineage(row), source_revision: revision, source_label: snapshot.label};
}

async function checkWriter(tx: Tx, instance: Connection, b: PluginRequest) {
  if (!accountDevice(instance) || !pluginConfigSchema.parse(instance.desiredConfig).sync_enabled) throw denied();
  const {session} = await resolveBinding(tx, instance, 'codex', b.native_id, false);
  if (!session || session.id !== b.session_id || session.taskId !== b.task_id ||
    session.archived || session.mode === 'locked' || session.sessionClass === 'group') throw denied();
  await verifySessionWriterLock(tx, session.id, b.run_id, 'plugin:' + instance.id);
  const [task] = await tx.execute(sql`SELECT id FROM tasks WHERE id=${b.task_id}
    AND owner_user_id=${instance.ownerUserId} FOR SHARE`);
  if (!task) throw denied();
  return session;
}

export async function waiter(tx: Tx, instance: Connection, b: PluginRequest, enabled: boolean) {
  const session = await checkWriter(tx, instance, b);
  const owner = instance.ownerUserId;
  const actor = 'plugin:' + instance.id;
  const pages = b.action === 'create' || b.action === 'revise' ? validatePreviews(b) : new Map();
  const source = b.action === 'create' && b.source_id && b.source_revision
    ? await branchSource(tx, owner, b.task_id, b.source_id, b.source_revision) : null;
  let created = false;
  // Opt-out stops new remote waits. Existing verified answers and lost
  // create/revise replies still need the normal, exact-bound recovery path.
  if (enabled && b.action === 'create') {
    const waits = b.capabilities.includes('decision.wait.v1');
    const clarifies = waits && b.capabilities.includes('decision.clarify.v1');
    const [clock] = await tx.execute<{valid:boolean}>(sql`SELECT ${b.expires_at}::timestamptz
      BETWEEN clock_timestamp() AND clock_timestamp()+interval '24 hours' AS valid`);
    if (!clock.valid) throw new ApprovalError('INVALID_EXPIRY', 400);
    const [added] = await tx.execute(sql`
      INSERT INTO approval_questions (id,owner_id,session_id,task_id,project_id,instance_id,device_id,agent,
        native_id,run_id,grant_created_at,state,can_clarify,request_hash,question,history,expires_at)
      SELECT ${b.id},${owner},${session.id},${b.task_id},${session.projectId},${instance.id},${instance.deviceId},
        'codex',${session.externalKey!.split(':')[2]},${b.run_id},c.created_at,${waits ? 'open' : 'local'},
        ${clarifies},${digest(b)},${JSON.stringify(b.question)}::jsonb,
        CASE WHEN ${!!source} THEN '[]'::jsonb ELSE
          jsonb_build_array(jsonb_build_object('revision',1,'action','create','at',clock_timestamp(),
            'actor',${actor}::text,'question',${JSON.stringify(b.question)}::jsonb,'text',NULL)) END,${b.expires_at}
      FROM connection_sessions c WHERE c.instance_id=${instance.id} AND c.session_id=${session.id}
        AND c.purpose='upload' AND c.local_key=${session.externalKey} AND c.expires_at IS NULL
      ON CONFLICT DO NOTHING RETURNING id`);
    created = Boolean(added);
    // Check only new writes so lost replies remain recoverable even when
    // the owner has since disabled Artifacts. Failure rolls back the insert.
    if (created) await storeDemos(tx,owner,b,pages);
    // Reserve the question ID before allocating a number. Retries cannot
    // consume a sibling number or change the original history entry.
    if (created && source) {
      const revision_label = await nextLabel(tx, source.lineage, source.source_label);
      const entry = {...source, revision_label, revision:1, action:'create', actor, question:b.question, text:null};
      await tx.execute(sql`UPDATE approval_questions
        SET history=jsonb_build_array(${JSON.stringify(entry)}::jsonb || jsonb_build_object('at',created_at))
        WHERE id=${b.id}`);
    }
  }

  const [row] = await rows(tx, owner, sql`q.id=${b.id} AND q.session_id=${session.id} AND q.task_id=${b.task_id}
    AND q.run_id=${b.run_id} AND q.instance_id=${instance.id} AND lower(q.native_id)=${b.native_id}`, undefined, 'update');
  if (!row && !enabled && b.action === 'create') throw new ApprovalError('LOCAL_ACTION_REQUIRED', 503);
  if (!row || !row.authorized || !row.online) throw denied();
  if (row.expired) throw new ApprovalError('WAIT_EXPIRED');
  // The settings transaction moves pending rows to local. Fail closed if a
  // preference was changed by another mechanism without updating the row.
  if (!enabled && (row.state === 'open' || row.state === 'clarification'))
    throw new ApprovalError('LOCAL_ACTION_REQUIRED', 503);
  if (b.action === 'create') {
    if (row.request_hash !== digest(b) || row.revision !== 1) throw new ApprovalError('REQUEST_ID_REUSED');
    if (created && row.state === 'open') {
      const automatic = await answerAutomatically(tx,row);
      if (automatic) return automatic;
      await tx.execute(sql`SELECT pcp_queue_notification('approval.requested',${b.id})`);
    }
    return item(row);
  }
  if (b.revision !== row.revision) {
    const last = row.history.find(e => e.action === 'revise' && e.revision === row.revision);
    if (b.action === 'revise' && row.revision === b.revision + 1 && last?.text === b.response &&
        isDeepStrictEqual(row.question, b.question)) return item(row);
    throw new ApprovalError('STALE_REVISION');
  }
  if (b.action === 'poll') return item(row);
  if (b.action === 'cancel') {
    if (row.state === 'cancelled') return item(row);
    if (!['open','clarification'].includes(row.state)) throw new ApprovalError('ALREADY_HANDLED');
    row.state = 'cancelled';
    return save(tx, row, actor, 'cancel');
  }
  if (b.action === 'revise') {
    if (!enabled) throw new ApprovalError('LOCAL_ACTION_REQUIRED', 503);
    if (row.state !== 'clarification' || !row.can_clarify || row.revision >= 32)
      throw new ApprovalError('REVISION_NOT_REQUESTED');
    await storeDemos(tx,owner,b,pages);
    const prior = requestedSource(row);
    const current = revisions(row)[0].label;
    const parent = prior?.label ?? current.split('.').slice(0, -1).join('.');
    const label = parent ? await nextLabel(tx, lineage(row), parent) : undefined;
    row.revision++;
    row.clarification = null;
    row.question = b.question;
    row.state = 'open';
    const revised = await save(tx, row, actor, 'revise', b.response, {
      revision_label: label, source_revision: prior?.revision, source_label: prior?.label,
    });
    // The idempotent replay path above returns without queuing this revision again.
    const automatic = await answerAutomatically(tx,row);
    if (automatic) return automatic;
    await tx.execute(sql`SELECT pcp_queue_notification('approval.requested',${b.id})`);
    return revised;
  }
  if (!row.decision || row.decision.id !== b.decision_id) throw new ApprovalError('DECISION_MISMATCH');
  if (b.action === 'consume') {
    if (row.state === 'claimed') return item(row);
    if (row.state !== 'answered') throw new ApprovalError('DECISION_NOT_AVAILABLE');
    row.state = 'claimed';
  } else {
    if (row.state === 'consumed') return item(row);
    if (row.state !== 'claimed') throw new ApprovalError('CLAIM_REQUIRED');
    row.state = 'consumed';
  }
  return save(tx, row, actor, b.action, b.decision_id);
}
