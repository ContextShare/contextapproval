import { isDeepStrictEqual } from 'node:util';
import { sql } from 'drizzle-orm';
import { componentEnabled } from '../component-settings';
import { resolveBinding } from '../session-binding';
import { accountDevice, type Connection } from '../plugin-auth';
import { pluginConfigSchema } from '../plugin-contract';
import { verifySessionWriterLock } from '../session-writer-lock';
import { ApprovalError } from './component';
import { digest, item, rows, save, type Tx } from './store';
import type { PluginRequest, Question } from './contract';

const denied = () => new ApprovalError('NOT_BOUND_TO_WAITER', 403);

// Validate metadata only. Never return file contents to the plugin or add
// them to history. The owner's Artifacts session separately authorizes reads.
async function checkDemos(tx: Tx, owner: string, task: string, question: Question) {
  const refs = question.options.flatMap(option => option.demo ? [option.demo] : []);
  if (!refs.length) return;
  const unavailable = () => new ApprovalError('DEMO_UNAVAILABLE', 409,
    'The selected demo revision is unavailable in this task. Check Artifacts and the file version.');
  if (!await componentEnabled('contextartifacts', owner, tx)) throw unavailable();
  const [invalid] = await tx.execute(sql`
    SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(refs)}::jsonb)
      AS r(asset_id uuid,version integer,sha256 text)
    WHERE NOT EXISTS (
      SELECT FROM task_assets f JOIN task_asset_versions v ON v.asset_id=f.id
      WHERE f.owner_user_id=${owner} AND f.task_id=${task} AND (lower(f.name) LIKE '%.json' OR lower(f.name) LIKE '%.html')
        AND f.id=r.asset_id AND v.version=r.version AND v.sha256=r.sha256 AND v.size_bytes>0
    ) LIMIT 1`);
  if (invalid) throw unavailable();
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
        jsonb_build_array(jsonb_build_object('revision',1,'action','create','at',clock_timestamp(),
          'actor',${actor}::text,'question',${JSON.stringify(b.question)}::jsonb,'text',NULL)),${b.expires_at}
      FROM connection_sessions c WHERE c.instance_id=${instance.id} AND c.session_id=${session.id}
        AND c.purpose='upload' AND c.local_key=${session.externalKey} AND c.expires_at IS NULL
      ON CONFLICT DO NOTHING RETURNING id`);
    created = Boolean(added);
    // Check only new writes so lost replies remain recoverable even when
    // the owner has since disabled Artifacts. Failure rolls back the insert.
    if (created) await checkDemos(tx, owner, b.task_id, b.question);
  }

  const [row] = await rows(tx, owner, sql`q.id=${b.id} AND q.session_id=${session.id} AND q.task_id=${b.task_id}
    AND q.run_id=${b.run_id} AND q.instance_id=${instance.id} AND lower(q.native_id)=${b.native_id}`, undefined, true);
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
    await checkDemos(tx, owner, b.task_id, b.question);
    row.revision++;
    row.clarification = null;
    row.question = b.question;
    row.state = 'open';
    const revised = await save(tx, row, actor, 'revise', b.response);
    // The idempotent replay path above returns without queuing this revision again.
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
