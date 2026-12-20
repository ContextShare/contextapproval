import { sql, type SQL } from 'drizzle-orm';
import { approvalComponent } from '@/lib/approval/component';
import { ownedQuestions } from '@/lib/approval/store';

export function approvalResults(owner: string, visible: SQL, match: (field: SQL) => SQL) {
  if (!approvalComponent().enabled) return null;
  return sql`
    SELECT q.id::text AS id, q.question->>'title' AS title, q.updated_at AS activity
    ${ownedQuestions()}
    WHERE q.owner_id=${owner} AND (${visible}) AND ${match(sql`concat_ws(' ',q.id,q.task_id,q.session_id,
      q.device_id,q.agent,q.project_id,q.question->>'title',q.question->>'where',q.question->>'why',
      q.question->>'how',q.question->>'context',q.question->'options',q.clarification,q.decision->>'reason')`)}`;
}
