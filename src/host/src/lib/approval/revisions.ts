import type { ApprovalItem } from './contract';

type Log = Pick<ApprovalItem, 'history' | 'question' | 'revision' | 'revision_label'>;

// The adapter accepts at most 512 characters. Reserve a separator and a
// full bigint so all future siblings in the new branch can still be read.
export const canBranchFrom = (label: string) => label.length + 1 + 19 <= 512;

// Only prompts are selectable. Delivery, cancellation and answer events never
// replace the prompt or add entries to the revision menu.
export function revisions(item: Log) {
  const prompts = item.history.filter(e => e.question && (e.action === 'create' || e.action === 'revise'));
  const result = prompts.map(e => ({
    revision: e.revision, label: e.revision_label ?? String(e.revision), question: e.question!,
    source: e.source_label,
  }));
  if (!result.some(r => r.revision === item.revision)) {
    result.push({revision: item.revision, label: item.revision_label ?? String(item.revision),
      question: item.question, source: undefined});
  }
  return result.reverse();
}

export function requestedSource(item: Log) {
  const latest = item.history.at(-1);
  if (latest?.action !== 'clarify' || !latest.source_revision) return;
  const source = revisions(item).find(r => r.revision === latest.source_revision);
  if (source) return {revision: source.revision, label: source.label, question: source.question};
}

// A response always follows its request in numeric order. A branch may
// discuss a different prompt from the one current at submission time.
export function exchanges(item: Log, selected: number) {
  const snapshots = revisions(item);
  return item.history.flatMap((entry, i) => {
    if (entry.action !== 'clarify' || !entry.text) return [];
    const source = entry.source_revision ?? entry.revision;
    const next = item.history[i + 1];
    const reply = next?.action === 'revise' && next.revision === entry.revision + 1 ? next : undefined;
    if (selected !== source && selected !== reply?.revision) return [];
    return [{
      question: entry.text, answer: reply?.text,
      source: snapshots.find(r => r.revision === source)?.label ?? String(source),
      result: reply?.revision_label ?? (reply && String(reply.revision)),
    }];
  });
}
