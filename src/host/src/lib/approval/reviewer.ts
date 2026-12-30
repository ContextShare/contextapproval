import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import type { UiActor } from '../ui-auth';
import { previewDefaults, recheckDefaults } from '../contextapproval.mjs';
import { automaticChoice, type AutoRecord, type HumanRequest } from './contract';
import { autoPolicy } from './preference';
import { ApprovalError } from './component';
import { canBranchFrom, revisions } from './revisions';
import { digest, humanRow, item, rows, save, type Row, type Tx } from './store';

async function answer(tx: Tx, row: Row, actor: string, choice: string, reason: string,
  source: 'answer' | 'bulk_answer' | AutoRecord = 'answer') {
  if (item(row).state !== 'open' || row.decision) throw new ApprovalError('NO_LONGER_OPEN');
  const option = row.question.options.find(o => o.id === choice);
  if (!option) throw new ApprovalError('INVALID_CHOICE', 400);
  if (option.requires_text && !reason.trim()) throw new ApprovalError('REASON_REQUIRED',400);
  const automatic = typeof source !== 'string';
  row.state = 'answered';
  row.decision = {id: randomUUID(), choice_id: choice, reason, at: new Date(row.now).toISOString(),
    ...(automatic && {source:'auto_approval' as const,auto_approval:source})};
  return save(tx, row, actor, automatic ? 'auto_answer' : source, choice, automatic ? {auto_approval:source} : {});
}

// Only called on a newly persisted, locked revision after the active writer,
// grant, owner, task and lease have been checked. Replays never re-evaluate it.
export async function answerAutomatically(tx: Tx, row: Row) {
  if (item(row).state !== 'open' || row.decision || row.clarification) return;
  const policy = await autoPolicy(tx,row.owner_id);
  if (!policy.enabled) return;
  const choice = automaticChoice(row.question,policy.threshold);
  if (!choice) return;
  const {choice_id,confidence,uncertainty} = choice;
  // Older adapters surface only the reason and choice to the waiting agent.
  return answer(tx,row,'policy:'+row.owner_id,choice_id,'Automatically selected by the account policy.',
    {...policy,confidence,uncertainty});
}

type Skip = {id: string; reason: string};

export async function review(tx: Tx, actor: UiActor, b: Exclude<HumanRequest,{action:'set_auto_approval'}>) {
  const owner = actor.userId;
  const by = 'user:' + owner;
  if (b.action === 'preview') {
    const selected = await rows(tx, owner, sql`q.id IN (${sql.join(b.items.map(x => sql`${x.id}`), sql`,`)})`, actor);
    const {eligible,skipped} = previewDefaults(b.items, selected.map(item));
    // A preview never confers permission. Bind its exact ordered list and expire it.
    await tx.execute(sql`DELETE FROM approval_previews WHERE expires_at <= clock_timestamp()`);
    const [preview] = await tx.execute<{preview_id: string; expires_at: string}>(sql`
      INSERT INTO approval_previews (id,owner_id,selection_hash)
        VALUES (${randomUUID()},${owner},${digest(eligible)}) RETURNING id AS preview_id,expires_at`);
    return {...preview, expires_at: new Date(preview.expires_at).toISOString(), eligible, skipped};
  }
  if (b.action === 'confirm') {
    const [preview] = await tx.execute(sql`DELETE FROM approval_previews
      WHERE id=${b.preview_id} AND owner_id=${owner} AND selection_hash=${digest(b.items)}
        AND expires_at>clock_timestamp() RETURNING id`);
    if (!preview) throw new ApprovalError('PREVIEW_REQUIRED', 409, 'The approval preview changed or expired. Choose Approve all recommended again.');
    const accepted: string[] = [];
    const skipped: Skip[] = [];
    // A common order prevents competing selections from locking questions in reverse.
    for (const selection of [...b.items].sort((a,b) => a.id.localeCompare(b.id))) {
      const {id,choice_id} = selection;
      const row = await humanRow(tx, actor, id);
      const checked = recheckDefaults([selection], row ? [item(row)] : []);
      if (!row || !checked.eligible.length) {
        skipped.push(...checked.skipped);
        continue;
      }
      try {
        await answer(tx, row, by, choice_id, '', 'bulk_answer');
        accepted.push(id);
      } catch (e) {
        if (!(e instanceof ApprovalError)) throw e;
        skipped.push({id, reason: 'Question no longer active'});
      }
    }
    return {accepted,skipped};
  }
  const row = await humanRow(tx, actor, b.id);
  if (!row) throw new ApprovalError('NOT_FOUND', 404);
  if (row.revision !== b.revision) throw new ApprovalError('STALE_REVISION');
  const current = item(row);
  if (b.action === 'answer') return {item: await answer(tx, row, by, b.choice_id, b.reason ?? '')};
  if (b.action === 'local') {
    if (!current.can_local) throw new ApprovalError('ALREADY_HANDLED');
    row.state = 'local';
    return {item: await save(tx, row, by, 'local')};
  }
  if (!row.can_clarify || current.state !== 'open' || row.revision >= 32)
    throw new ApprovalError('CANNOT_CLARIFY');
  if (b.source_revision && !revisions(row).some(r => r.revision === b.source_revision && canBranchFrom(r.label)))
    throw new ApprovalError('INVALID_SOURCE_REVISION');
  row.state = 'clarification';
  row.clarification = b.text;
  return {item: await save(tx, row, by, 'clarify', b.text, {source_revision: b.source_revision})};
}
