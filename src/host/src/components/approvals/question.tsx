import Link from 'next/link';
import { useState } from 'react';
import { Check, Clock3, FileText, FolderOpen, MessageCircleQuestion, MessageSquare, Monitor, TriangleAlert } from 'lucide-react';
import { approvalFolderLink, approvalUpload } from '@/lib/artifact-preview';
import { useComponentEnabled } from '@/lib/use-component-settings';
import { uncertainty, type ApprovalItem, type Question } from '@/lib/approval/contract';
import { canBranchFrom, exchanges, revisions } from '@/lib/approval/revisions';
import { control } from '@cdk/styles';
import { formatTime, unsupportedWait, type ResponseAction } from './inbox';
import { DemoButton, input, LatestMessageLink, link, ModelConfidence, primary, quiet, secondary, Status, Uncertainty } from './controls';

type QuestionProps = {
  item: ApprovalItem;
  busy: boolean;
  respond: (action: ResponseAction) => void;
};

const stateText = {
  open: '',
  clarification: 'Waiting for the agent to answer your question and send a new revision.',
  answered: 'The decision is saved. The agent has not claimed it yet.',
  claimed: 'The agent claimed this decision. Acknowledgment is pending.',
  consumed: 'The original agent acknowledged this decision.',
  local: 'Continue on the original device. This question no longer accepts remote answers.',
  expired: 'The response window closed. Ask the agent to send a new question if needed.',
  cancelled: 'This request has been cancelled. No further response is possible.',
  offline: 'The agent is offline. Remote answers are paused until it reconnects.',
};

function Scope({ item }: { item: ApprovalItem }) {
  const artifacts = useComponentEnabled('contextartifacts');
  const folder = artifacts && revisions(item).some(r => r.question.options.some(o => o.demo && approvalUpload(o.demo)));
  return (
    <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 text-xs ${quiet}`}>
      <span className="inline-flex min-w-0 items-center gap-1.5"><Monitor size={14} className="shrink-0" />
        <span>{item.agent} · {item.device_id}</span>
      </span>
      <Link href={`/tasks/${encodeURIComponent(item.task_id)}`} className={`${link} inline-flex items-center gap-1`}>
        <FileText size={14} /> Task
      </Link>
      <Link href={`/dashboard?session=${encodeURIComponent(item.session_id)}`} className={`${link} inline-flex items-center gap-1`}>
        <MessageSquare size={14} /> Session
      </Link>
      <LatestMessageLink id={item.id} title={item.question.title} />
      {folder && <a href={approvalFolderLink({approval:item.id})} target="_blank" rel="noopener noreferrer"
        className={link+' inline-flex min-h-9 items-center gap-1'}>
        <FolderOpen size={14} aria-hidden /> Approval folder
      </a>}
      <details className="group open:w-full">
        <summary className="w-fit cursor-pointer font-medium hover:underline">Request details</summary>
        <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md bg-slate-50 p-3 dark:bg-slate-950">
          {[
            ['Question', item.id], ['Project', item.project_id], ['Task', item.task_id],
            ['Session', item.session_id], ['Thread', item.native_id], ['Run', item.run_id],
            ['Created', formatTime(item.created_at)], ['Updated', formatTime(item.updated_at)],
          ].map(([name, value]) => value && <div key={name} className="contents">
            <dt>{name}</dt><dd className="font-mono">{value}</dd>
          </div>)}
        </dl>
      </details>
    </div>
  );
}

function Brief({ question }: { question: Question }) {
  return (
    <dl className="grid gap-x-4 gap-y-1 text-sm leading-relaxed sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2">
      {[['Where', question.where], ['Why blocked', question.why], ['How', question.how], ['Context', question.context]]
        .map(([name, value]) => <div key={name} className="contents">
          <dt className={`mt-1 font-medium sm:mt-0 ${quiet}`}>{name}</dt>
          <dd dir="auto" className="whitespace-pre-wrap">{value}</dd>
        </div>)}
      {!!question.evidence?.length && <>
        <dt className={`mt-1 font-medium sm:mt-0 ${quiet}`}>Evidence</dt>
        <dd>
          <ul className="space-y-1 font-mono text-xs leading-5">
            {question.evidence.map((text, index) => <li key={index} dir="auto">{text}</li>)}
          </ul>
        </dd>
      </>}
    </dl>
  );
}

function Option({ option, recommended }: { option: Question['options'][number]; recommended: boolean }) {
  return (
    <span className="block min-w-0 flex-1 text-sm">
      <span className="flex flex-wrap items-start gap-x-2 gap-y-1">
        <strong className="font-semibold" dir="auto">{option.label}</strong>
        {option.requires_text && <span className={quiet+' text-xs'}>Reason required</span>}
        {recommended && <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
          Recommended
        </span>}
        <ModelConfidence value={option.confidence} />
      </span>
      <span className={`mt-2 grid gap-x-5 gap-y-1.5 sm:grid-cols-2 ${quiet}`}>
        <span><span className="mr-1.5 font-medium text-emerald-800 dark:text-emerald-300">Advantage</span>
          <bdi>{option.advantage}</bdi>
        </span>
        <span><span className="mr-1.5 font-medium text-amber-800 dark:text-amber-300">Drawback</span>
          <bdi>{option.drawback}</bdi>
        </span>
      </span>
    </span>
  );
}

function Clarifications({item, revision}: {item: ApprovalItem; revision: number}) {
  const messages = exchanges(item, revision);
  if (!messages.length) return null;
  return <section aria-label="Clarifications" className="space-y-3 text-sm">
    {messages.map(({question, answer, source, result}, index) =>
      <div key={index} className="space-y-2 rounded-md bg-slate-50 p-3 dark:bg-slate-950">
        <div>
          <h3 className="font-medium">Your question · Revision {source}</h3>
          <p className="whitespace-pre-wrap" dir="auto">{question}</p>
        </div>
        {answer && <div>
          <h3 className="font-medium">Agent reply · Revision {result}</h3>
          <p className="whitespace-pre-wrap" dir="auto">{answer}</p>
        </div>}
      </div>)}
  </section>;
}

type Snapshot = ReturnType<typeof revisions>[number];

function NewWaiter({id, snapshot}: {id: string; snapshot: Snapshot}) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const message = `Branch from revision ${snapshot.label} of this approval. Ask for a fresh decision in the same task ` +
    `with source_id=${id} and source_revision=${snapshot.revision}. Do not reuse the earlier decision.`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
    } catch { setManual(true); }
  }
  return <details className="space-y-2 text-sm">
    <summary className={`w-fit cursor-pointer ${link}`}>Branch from revision {snapshot.label}</summary>
    <p>Send this request to the agent. The original decision stays in history.</p>
    <textarea readOnly aria-label="Branch request" value={message} className={input} rows={4}
      onFocus={event => event.target.select()} />
    <button type="button" className={secondary} onClick={copy}>{copied ? 'Copied' : 'Copy request'}</button>
    {manual && !copied && <p role="status">Select and copy the request above.</p>}
  </details>;
}

export function QuestionDetail(props: QuestionProps) {
  const [selected, select] = useState<number | null>(null);
  const options = revisions(props.item);
  const snapshot = options.find(r => r.revision === selected) ?? options[0];
  const {state, revision} = props.item;
  return <RevisionDetail {...props} snapshot={snapshot} options={options}
    key={`${revision}:${state}:${snapshot.revision}`}
    select={next => select(next === revision ? null : next)} />;
}

function RevisionDetail({item, busy, respond, snapshot, options, select}: QuestionProps & {
  snapshot: Snapshot; options: Snapshot[]; select: (revision: number) => void;
}) {
  const {id, revision, state} = item;
  const {question} = snapshot;
  const current = snapshot.revision === revision;
  const decision = current ? item.decision : null;
  const canBranch = state === 'open' && item.can_clarify && canBranchFrom(snapshot.label);
  const complete = ['consumed', 'expired', 'cancelled', 'local'].includes(state);
  const [choice, setChoice] = useState('');
  const [reason, setReason] = useState('');
  const requiresText = question.options.find(option=>option.id===choice)?.requires_text;
  const [clarification, setClarification] = useState('');
  const [mode, setMode] = useState<'choose' | 'clarify' | 'branch' | 'local'>('choose');
  const open = current && state === 'open';
  const choose = open && mode === 'choose';
  const chosen = decision && question.options.find(option => option.id === decision.choice_id);
  return (
    <article aria-labelledby="question-title" className="min-w-0 space-y-5 p-4 [overflow-wrap:anywhere] sm:p-6">
      <header className="space-y-3">
        <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 text-xs ${quiet}`}>
          {current ? <Status state={state} /> : <span>Read only</span>}
          <select aria-label="Revision" value={snapshot.revision} disabled={busy}
            className={`${control} min-h-9 min-w-0 max-w-full font-medium`}
            onChange={e => select(Number(e.target.value))}>
            {options.map(r => <option key={r.revision} value={r.revision}>Revision {r.label}</option>)}
          </select>
          {snapshot.source && <span>Branched from revision {snapshot.source}</span>}
          {!current && <button type="button" className={link} disabled={busy}
            onClick={() => select(revision)}>View latest revision {options[0].label}</button>}
          {question.urgency === 'urgent' && <strong className="text-rose-700 dark:text-rose-300">Urgent</strong>}
          {current && <time className="inline-flex items-center gap-1 sm:ml-auto" dateTime={decision?.at ?? item.expires_at}>
            <Clock3 size={14} /> {decision ? 'Decided' : state === 'expired' ? 'Expired' : 'Expiry'} {formatTime(decision?.at ?? item.expires_at)}
          </time>}
        </div>
        <h2 id="question-title" dir="auto" className="text-xl font-semibold leading-tight tracking-tight sm:text-2xl">
          {question.title}
        </h2>
        <Scope item={item} />
      </header>
      {current && !open && <div role="status" className="space-y-1 rounded-md bg-slate-100 p-3 text-sm dark:bg-slate-800">
        {chosen && <p className="font-semibold">Decision · {chosen.label}</p>}
        {decision?.auto_approval && <p className="tabular-nums">
          Auto-approved · Option uncertainty {decision.auto_approval.uncertainty} below {decision.auto_approval.threshold}
          {' · '}Confidence {decision.auto_approval.confidence} · Policy v{decision.auto_approval.version}
        </p>}
        <p>{unsupportedWait(item)
          ? `This agent cannot wait for remote decisions. Answer on ${item.device_id} in the original session.`
          : stateText[state]}</p>
        {decision?.reason && !decision.auto_approval && <p className="whitespace-pre-wrap">Reason · {decision.reason}</p>}
        {item.clarification_source && item.clarification_source.revision !== revision &&
          <button type="button" className={link} onClick={() => select(item.clarification_source!.revision)}>
            View branch request on revision {item.clarification_source.label}
          </button>}
      </div>}
      <Brief question={question} />
      <Clarifications item={item} revision={snapshot.revision} />
      {question.manual_only && question.impact==='normal' && <p className="text-sm font-medium">Individual review required.</p>}
      {question.impact !== 'normal' && <p className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
        <TriangleAlert size={17} className="mt-0.5 shrink-0" />
        {question.impact === 'security' ? 'Security-sensitive' : 'Destructive'} decision. Individual review required.
      </p>}
      <fieldset className="min-w-0 space-y-2.5">
        <legend className="mb-1 w-full">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">{choose ? 'Choose one option' : 'Options'}</span>
            <Uncertainty value={current ? item.uncertainty : uncertainty(question.options)} />
          </span>
        </legend>
        {question.options.map(option => {
          const selected = (choose ? choice : decision?.choice_id) === option.id;
          return <div key={option.id} className={`rounded-lg border
            ${choose ? 'hover:border-sky-500 focus-within:ring-2 focus-within:ring-sky-600' : ''}
            ${selected ? 'border-sky-600 bg-sky-50 dark:border-sky-400 dark:bg-sky-950/40' : 'border-slate-200 dark:border-slate-700'}`}>
            <label className={`flex items-start gap-3 p-3 sm:p-4 ${choose ? 'cursor-pointer' : ''}`}>
            {choose && <input disabled={busy} type="radio" name="choice" value={option.id} aria-label={option.label} checked={selected}
              className="mt-0.5 h-4 w-4 shrink-0 accent-sky-700 dark:accent-sky-400" onChange={() => setChoice(option.id)} />}
            {!choose && selected && <Check size={18} aria-label="Selected" className="shrink-0 text-sky-700 dark:text-sky-300" />}
            <Option option={option} recommended={question.recommended_id === option.id} />
            </label>
            {option.demo && <div className="px-3 pb-3 sm:px-4 sm:pb-4">
              <DemoButton task={item.task_id} approval={item.id} pin={option.demo} label={option.label} thumbnail />
            </div>}
          </div>;
        })}
      </fieldset>
      {complete && canBranchFrom(snapshot.label) && <NewWaiter id={id} snapshot={snapshot} />}
      {(open || canBranch || (current && item.can_local)) && <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-700">
        {mode === 'choose' && <>
          {open && <label className="block text-sm font-medium">
            Reason <span className={`font-normal ${quiet}`}>{requiresText ? '(required)' : '(optional)'}</span>
            <textarea value={reason} required={requiresText} onChange={e => setReason(e.target.value)} maxLength={2000}
              className={`mt-1 block ${input}`} rows={2} disabled={busy} />
          </label>}
          <div className="flex flex-wrap items-center gap-2">
            {open && <button className={primary} disabled={!choice || busy || (requiresText && !reason.trim())}
              onClick={() => respond({ action: 'answer', id, revision, choice_id: choice, reason: reason.trim() })}>
              <Check size={17} /> Submit choice
            </button>}
            {open && item.can_clarify && <button className={secondary} disabled={busy} onClick={() => setMode('clarify')}>
              <MessageCircleQuestion size={16} /> Ask for clarification
            </button>}
            {canBranch && <button className={secondary} disabled={busy} onClick={() => setMode('branch')}>
              Branch from revision {snapshot.label}
            </button>}
            {current && item.can_local && <button className={`${secondary} sm:ml-auto`} disabled={busy}
              onClick={() => setMode('local')}>Decide locally</button>}
          </div>
        </>}
        {(mode === 'clarify' || mode === 'branch') && <label className="block text-sm font-medium">
          {mode === 'branch' ? `What should the agent change from revision ${snapshot.label}?` : 'What should the agent clarify?'}
          <textarea value={clarification} onChange={e => setClarification(e.target.value)} maxLength={2000}
            className={`mt-2 block ${input}`} rows={3} disabled={busy} />
        </label>}
        {mode === 'local' && <p className="text-sm">Close this remote request without selecting an option? Continue on the original device.</p>}
        {mode !== 'choose' && <div className="flex flex-wrap gap-2">
          {mode === 'clarify' || mode === 'branch'
            ? <button className={primary} disabled={busy || !clarification.trim() || !item.can_clarify}
              onClick={() => respond({ action: 'clarify', id, revision, text: clarification.trim(),
                ...(mode === 'branch' && {source_revision: snapshot.revision}) })}>
              {mode === 'branch' ? 'Request branch' : 'Send clarification request'}
            </button>
            : <button className={primary} disabled={busy || !item.can_local}
              onClick={() => respond({ action: 'local', id, revision })}>Confirm local decision</button>}
          <button className={secondary} disabled={busy} onClick={() => setMode('choose')}>Cancel</button>
        </div>}
      </div>}
    </article>
  );
}
