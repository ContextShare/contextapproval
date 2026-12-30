import { demoReference } from '@/lib/artifact-preview';
import { z } from 'zod';
import { uncertainty } from '../contextapproval.mjs';

const text = (limit: number) => z.string().trim().min(1).max(limit);
const choiceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export { demoSchema, type DemoReference, type DemoDocument } from '@/lib/artifact-preview';

const choice = z.object({
  id: choiceId, label: text(180), advantage: text(600), drawback: text(600),
  confidence: z.number().finite().nullable().optional(),
  demo: demoReference.optional(),
  requires_text: z.boolean().optional(),
}).strict();
const storedQuestion = z.object({
  title: text(200), where: text(500), why: text(2000), how: text(2000), context: text(2000),
  evidence: z.array(text(300)).max(10).optional(),
  impact: z.enum(['normal', 'destructive', 'security']), urgency: z.enum(['normal', 'urgent']),
  options: z.array(choice).min(2).max(12), recommended_id: choiceId.nullable().optional(),
  manual_only: z.boolean().optional(),
}).strict().refine(q => {
  const ids = new Set(q.options.map(o => o.id));
  return ids.size === q.options.length && (!q.recommended_id || ids.has(q.recommended_id));
});

// Keep pre-enforcement history readable. Only new submissions require scores.
export type Question = z.infer<typeof storedQuestion>;
export const questionSchema = storedQuestion.refine(q => uncertainty(q.options) !== null, {
  path: ['options'], message: 'Provide model confidence for every option, totaling one.',
});
const autoPolicy = z.object({
  enabled:z.boolean(),
  threshold:z.number().finite().gt(0).max(1).refine(n=>Number(n.toFixed(3))===n),
  version:z.number().int().min(0).max(2147483646),
}).strict();
export type AutoPolicy = z.infer<typeof autoPolicy>;
export type AutoRecord = AutoPolicy & {confidence:number; uncertainty:number};
export type Decision = { id: string; choice_id: string; reason: string; at: string;
  source?: 'auto_approval'; auto_approval?: AutoRecord };
export type HistoryEntry = {
  revision: number; at: string; actor: string; action: string; text: string | null; question?: Question;
  revision_label?: string; source_revision?: number; source_label?: string;
  auto_approval?: AutoRecord;
};
export type ApprovalState = 'open' | 'clarification' | 'answered' | 'claimed' | 'consumed' |
  'local' | 'expired' | 'cancelled' | 'offline';
export type ApprovalItem = {
  id: string; revision: number; session_id: string; task_id: string; project_id: string | null;
  device_id: string; agent: string; native_id: string; run_id: string;
  created_at: string; expires_at: string; updated_at: string; state: ApprovalState;
  question: Question; clarification: string | null; decision: Decision | null;
  revision_label?: string; clarification_source?: {revision: number; label: string; question: Question};
  uncertainty: number | null; can_clarify: boolean; can_local: boolean; history: HistoryEntry[];
};

const id = z.string().uuid().toLowerCase();
const revision = z.number().int().positive().max(2147483647);
const sourceRevision = revision.max(32).optional();
const ref = { id, revision };
const binding = { id, native_id: id, run_id: id, session_id: text(150), task_id: text(150) };
const bound = { ...binding, revision };
const decision = { ...bound, decision_id: id };
const previews = z.array(z.object({
  option_id: choiceId,
  // Preserve every byte, including a BOM or trailing newline. The waiter
  // also enforces UTF-8 byte limits and verifies the option's exact pin.
  html: z.string().min(1).max(16384).refine(html => !!html.trim() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]|\b[a-f0-9]{64}\b/iu.test(html)),
}).strict()).min(1).max(12).optional();
export const pluginSchema = z.discriminatedUnion('action', [
  z.object({ ...binding, action: z.literal('create'), expires_at: z.string().datetime({offset:true})
    .refine(value => Number.isFinite(Date.parse(value))).transform(value => new Date(value).toISOString()),
    source_id: id.optional(), source_revision: sourceRevision, previews,
    capabilities: z.array(z.enum(['decision.wait.v1', 'decision.clarify.v1'])).max(2), question: questionSchema }).strict(),
  z.object({ ...bound, action: z.literal('poll') }).strict(),
  z.object({ ...bound, action: z.literal('revise'), question: questionSchema, response: text(2000), previews }).strict(),
  z.object({ ...bound, action: z.literal('cancel') }).strict(),
  z.object({ ...decision, action: z.literal('consume') }).strict(),
  z.object({ ...decision, action: z.literal('ack') }).strict(),
]).refine(b => b.action !== 'create' || (b.source_id === undefined && b.source_revision === undefined)
  || (!!b.source_id && b.id !== b.source_id && !!b.source_revision && b.capabilities.includes('decision.wait.v1')),
  {message: 'A branch requires a fresh waiter and a source question and revision.'});
export type PluginRequest = z.infer<typeof pluginSchema>;
const selection = z.object(ref).strict();
const recommendation = selection.extend({ choice_id: choiceId });
const unique = (rows: {id: string}[]) => new Set(rows.map(r => r.id)).size === rows.length;
export const humanSchema = z.discriminatedUnion('action', [
  autoPolicy.extend({ action: z.literal('set_auto_approval') }),
  z.object({ ...ref, action: z.literal('answer'), choice_id: choiceId, reason: z.string().trim().max(2000).optional() }).strict(),
  z.object({ ...ref, action: z.literal('clarify'), text: text(2000), source_revision: sourceRevision }).strict(),
  z.object({ ...ref, action: z.literal('local') }).strict(),
  z.object({ action: z.literal('preview'), items: z.array(selection).min(1).max(100).refine(unique) }).strict(),
  z.object({ action: z.literal('confirm'), preview_id: id, items: z.array(recommendation).min(1).max(100).refine(unique) }).strict(),
]);
export type HumanRequest = z.infer<typeof humanSchema>;
export type Recommendation = z.infer<typeof recommendation>;

export { uncertainty, compareItems, individualReview, automaticChoice } from '../contextapproval.mjs';
