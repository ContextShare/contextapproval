import { sql } from 'drizzle-orm';
import { approvalComponent } from '@/lib/approval/component';
export { approvedTaskBridgePairs } from '@/lib/task-bridges';
export { decisionWaitsBySession } from '@/lib/approval/decision-waits';

export function sessionsWithDecisions(owner: string) {
  if (!approvalComponent().enabled) return sql`false`;
  return sql`EXISTS (
    SELECT 1 FROM approval_questions q WHERE q.owner_id=${owner} AND q.session_id=c.id)`;
}
