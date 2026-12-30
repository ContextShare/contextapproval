import type { Question, ApprovalItem, Recommendation } from './approval/contract';
export function uncertainty(options: Question['options']): number | null;
export function compareItems(a: ApprovalItem, b: ApprovalItem): number;
export function individualReview(question: Question, choiceId?: string | null): boolean;
export function automaticChoice(question: Question, threshold: number):
  {choice_id:string; confidence:number; uncertainty:number} | null;
type ReviewResult = {eligible:Recommendation[]; skipped:{id:string; reason:string}[]};
export function previewDefaults(items: Pick<Recommendation,'id'|'revision'>[], visible: ApprovalItem[]): ReviewResult;
export function recheckDefaults(items: Recommendation[], visible: ApprovalItem[]): ReviewResult;
