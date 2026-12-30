import { sql } from 'drizzle-orm';
import { createId } from '../auth';
import { componentEnabled } from '../component-settings';
import { events } from '../schema';
import { approvalComponent, ApprovalError } from './component';
import type { AutoPolicy } from './contract';
import type { Tx } from './store';

export async function ownerApproval(userId: string, tx?: Tx) {
  const component = approvalComponent();
  if (!component.enabled || await componentEnabled('contextapproval', userId, tx)) return component;
  return {...component, enabled: false, reason: 'Approval is off for this account. Decide on the original device.'};
}

// Callers hold the account FOR SHARE for new questions and FOR UPDATE
// for a preference change. That also serializes creation of the first row.
export async function autoPolicy(tx: Tx, owner: string): Promise<AutoPolicy> {
  const [saved] = await tx.execute<AutoPolicy>(sql`
    SELECT enabled,threshold::float8 AS threshold,version FROM approval_auto_policies WHERE owner_id=${owner}`);
  return saved ?? {enabled:false,threshold:0.5,version:0};
}

export async function saveAutoPolicy(tx: Tx, owner: string, {enabled,threshold,version}: AutoPolicy) {
  const existing = await autoPolicy(tx,owner);
  if (existing.version !== version) throw new ApprovalError('STALE_AUTO_POLICY');
  const [saved] = await tx.execute<AutoPolicy>(sql`
    INSERT INTO approval_auto_policies (owner_id,enabled,threshold,version)
      VALUES (${owner},${enabled},${threshold},1)
    ON CONFLICT (owner_id) DO UPDATE SET enabled=excluded.enabled,threshold=excluded.threshold,
      version=approval_auto_policies.version+1,updated_at=clock_timestamp()
      WHERE approval_auto_policies.version=${version}
    RETURNING enabled,threshold::float8 AS threshold,version`);
  if (!saved) throw new ApprovalError('STALE_AUTO_POLICY');
  await tx.insert(events).values({id:createId('evt'),actor:'user:'+owner,
    action:'approval.auto_policy_changed',detailsJson:{previous:existing,current:saved}});
  return {auto_approval:saved};
}

/** Called only by the authenticated owner settings transaction, under its user
 * row lock. Never issue a choice, retract a submitted answer, or revive a
 * pending question on re-enable. Expired questions keep their original state. */
export async function localizePendingApprovals(tx: Tx, userId: string) {
  await tx.execute(sql`UPDATE approval_questions
    SET state='local', updated_at=clock_timestamp(),
      history=history || jsonb_build_array(jsonb_build_object(
        'action','local', 'actor',${'user:' + userId}::text, 'text','Approval disabled in account settings',
        'revision',revision, 'at',clock_timestamp()))
    WHERE owner_id=${userId} AND state IN ('open','clarification')
      AND decision IS NULL AND expires_at>clock_timestamp()`);
  await tx.execute(sql`DELETE FROM approval_previews WHERE owner_id=${userId}`);
}
