import { sql } from 'drizzle-orm';
import { approvalComponent } from '@/lib/approval/component';
import { item, ownedQuestions, rows } from '@/lib/approval/store';
import { db } from '@/lib/db';
import type { LifecycleTx } from '@/lib/session-writer-lock';
import type { Owner } from '@/lib/session-health/evidence';

export { ownerApproval, localizePendingApprovals } from '@/lib/approval/preference';
export { activeTaskBridges } from '@/lib/task-bridges';

export async function actionable(tx: LifecycleTx, actor: Owner, ids: string[], enabled: boolean) {
  if (!enabled || !approvalComponent().enabled || !ids.length) return new Set<string>();
  const questions = await rows(tx, actor.userId, sql`q.state='open' AND q.decision IS NULL
    AND q.session_id IN (${sql.join(ids.map(id=>sql`${id}`),sql`,`)})`, actor);
  // Apply the same live lease, device, task, grant and revision checks as
  // the owner inbox. Never return question content or identifiers.
  return new Set(questions.filter(q => q.authorized && q.online && !q.expired).map(q => q.session_id));
}

export function visibleApproval() {
  if (!approvalComponent().enabled) return sql`false`;
  return sql`EXISTS (
    SELECT 1 ${ownedQuestions()} WHERE q.owner_id=n.user_id AND q.id::text=n.object_id
      AND u.component_preferences->'contextapproval' IS DISTINCT FROM 'false'::jsonb)`;
}

export async function approvalNotification(owner: string, id: string, revision: number) {
  if (!approvalComponent().enabled) return null;
  // A retry for an old prompt cannot alert on its replacement.
  const [question] = await db.transaction(tx => rows(tx, owner,
    sql`q.id::text=${id} AND q.revision=${revision}`));
  if (!question || item(question).state !== 'open') return null;
  const message = 'Review a pending question in PCP.';
  const origin = process.env.PCP_APP_URL;
  if (!origin || !URL.canParse(origin) || new URL(origin).protocol !== 'https:') return message;
  return message + '\n' + new URL('/approvals?id=' + question.id, new URL(origin).origin).href;
}
