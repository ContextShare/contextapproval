import { useEffect, useState } from 'react';
import { ChevronDown, ExternalLink, PanelsTopLeft, Search } from 'lucide-react';
import { Modal } from '@/components/modal';
import { demoSchema, type ApprovalItem, type DemoDocument, type DemoReference } from '@/lib/approval/contract';
import { labels } from './inbox';

import { control, button, link, quiet } from '@cdk/styles';

export { quiet, link };
export { primary } from '@cdk/styles';
export const input = control + ' w-full py-2';
export const secondary = button + ' bg-white text-slate-800 dark:bg-slate-900 dark:text-slate-100';

// Use a plain link so listing questions never preloads transcript content.
export function LatestMessageLink({ id, title }: { id: string; title: string }) {
  return <a href={`/approvals/${encodeURIComponent(id)}/context`} target="_blank" rel="noopener noreferrer"
    title={`Latest message for “${title}” (opens in a new tab)`}
    className={`${link} inline-flex min-h-9 shrink-0 items-center gap-1 rounded-sm text-xs`}>
    Latest message <ExternalLink size={13} aria-hidden="true" />
  </a>;
}

export function Status({ state }: Pick<ApprovalItem, 'state'>) {
  const color = state === 'open' ? 'bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200'
    : state === 'consumed' ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'
    : ['offline', 'local', 'clarification'].includes(state) ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
    : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300';
  return <span className={`rounded px-2 py-1 text-xs font-medium ${color}`}>{labels[state]}</span>;
}

export function ModelConfidence({ value }: { value: number | null | undefined }) {
  const valid = typeof value === 'number' && value >= 0 && value <= 1;
  return <span className={`ml-auto text-xs leading-5 tabular-nums ${quiet}`}>
    {valid ? `Model confidence ${Number((value * 100).toFixed(1))}%` : 'Model confidence unmeasured'}
  </span>;
}

export function Uncertainty({ value }: { value: number | null }) {
  return <span className={`inline-flex items-center gap-2 text-xs tabular-nums ${quiet}`}>
    {value == null ? 'Unmeasured' : <>
      <span className="h-1.5 w-12 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700" aria-hidden>
        <span className="block h-full rounded-full bg-sky-600 dark:bg-sky-400" style={{ width: `${value * 100}%` }} />
      </span>
      <span>Uncertainty {value.toFixed(2)}</span>
    </>}
  </span>;
}

type DemoView = DemoDocument['views'][number];
type DemoRow = DemoView['rows'][number];
const tones = {
  info: 'bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200',
  success: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200',
  attention: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
  neutral: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
};
const grid = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_1rem]';
const edge = 'border-slate-200 dark:border-slate-700';

function SampleRow({ row, layout }: { row: DemoRow; layout: DemoView['layout'] }) {
  const board = layout === 'board';
  return <details className={`group min-w-0 text-sm ${edge} ${board
    ? 'rounded-lg border bg-white shadow-sm dark:bg-slate-900'
    : layout === 'timeline' ? 'relative ml-3 border-l pl-2' : 'border-b last:border-0'}`}>
    <summary className={`cursor-pointer list-none rounded-md px-3 py-3 hover:bg-slate-50 focus-visible:outline-sky-500 dark:hover:bg-slate-800 [&::-webkit-details-marker]:hidden ${board ? 'flex flex-wrap items-center gap-2' : grid}`}>
      {layout === 'timeline' && <span className="absolute -left-[5px] top-5 h-2.5 w-2.5 rounded-full bg-sky-500 ring-4 ring-white dark:ring-slate-900" />}
      <span className={board ? 'w-full' : 'min-w-0'}>
        <strong className="block font-medium">{row.title}</strong>
        <span className={`mt-0.5 block text-xs leading-5 ${quiet}`}>{row.subtitle}</span>
      </span>
      {!board && <span className={`col-start-1 row-start-2 text-xs sm:col-auto sm:row-auto ${quiet}`}>{row.group}</span>}
      <span className={`w-fit rounded-md px-2 py-1 text-xs font-medium ${tones[row.tone]}`}>{row.status}</span>
      <ChevronDown aria-hidden size={15} className={`ml-auto justify-self-end group-open:rotate-180 ${quiet}`} />
    </summary>
    <dl className={`mx-3 mb-3 grid gap-x-3 gap-y-2 rounded-md bg-slate-50 p-3 text-xs leading-5 dark:bg-slate-950 ${board ? '' : 'sm:grid-cols-[auto_minmax(0,1fr)]'}`}>
      {row.details.map(({label,value},i) => <div key={i} className="contents">
        <dt className={`font-medium ${quiet}`}>{label}</dt><dd className="whitespace-pre-wrap">{value}</dd>
      </div>)}
    </dl>
  </details>;
}

function SampleView({ view }: { view: DemoView }) {
  const [query, filter] = useState('');
  const rows = view.rows.filter(row => [row.title,row.subtitle,row.group,row.status]
    .some(value => value.toLowerCase().includes(query.trim().toLowerCase())));
  return <div className="space-y-3">
    <div className="flex items-center justify-between gap-2">
      <label className="relative block min-w-0">
        <Search aria-hidden size={16} className={`absolute left-3 top-3 ${quiet}`} />
        <input type="search" aria-label="Filter demo" placeholder="Filter sample data" value={query}
          onChange={event => filter(event.target.value)} className={`${input} !pl-9`} />
      </label>
      <span className={`shrink-0 text-xs tabular-nums ${quiet}`}>{rows.length} of {view.rows.length}</span>
    </div>
    {rows.length === 0 ? <p role="status" className={`py-4 text-sm ${quiet}`}>No matching examples. Clear the filter to see all rows.</p>
      : view.layout === 'board'
        ? <div className="grid items-start gap-3 md:grid-cols-3">
          {Array.from(new Set(rows.map(row => row.group))).map(group =>
            <section key={group} className="min-w-0 space-y-2 rounded-lg bg-slate-100 p-2 dark:bg-slate-950">
              <h4 className="px-1 py-1 text-sm font-semibold">{group}</h4>
              {rows.filter(row => row.group === group).map(row => <SampleRow key={view.rows.indexOf(row)} row={row} layout="board" />)}
            </section>)}
        </div>
        : <div className={view.layout === 'table' ? `rounded-lg border ${edge}` : ''}>
          <div className={`${grid} hidden rounded-t-lg bg-slate-100 px-3 py-2 text-xs font-medium dark:bg-slate-800 sm:grid ${quiet}`}>
            {view.columns.map((label,i) => <span key={i}>{label}</span>)}
          </div>
          {rows.map(row => <SampleRow key={view.rows.indexOf(row)} row={row} layout={view.layout} />)}
        </div>}
  </div>;
}

// The Artifacts endpoint checks the owner, exact task, version and stored
// bytes. Check the question's independent pin before parsing any sample.
export function parseDemo(payload: unknown, pin: DemoReference): DemoDocument | null {
  const doc = payload as {file?: {id?: string; version?: number; sha256?: string; name?: string}; content?: string} | null;
  if (!doc?.file || doc.file.id !== pin.asset_id || doc.file.version !== pin.version ||
      doc.file.sha256 !== pin.sha256 || typeof doc.file.name !== 'string' || !/\.json$/i.test(doc.file.name) ||
      typeof doc.content !== 'string' || new TextEncoder().encode(doc.content).length > 65536) return null;
  try {
    const result = demoSchema.safeParse(JSON.parse(doc.content));
    return result.success ? result.data : null;
  } catch { return null; }
}

function DemoContent({ task, pin }: { task: string; pin: DemoReference }) {
  const [demo, load] = useState<DemoDocument | null>(null);
  const [view, select] = useState(0);
  const [error, fail] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      const path = `/api/v1/artifacts/tasks/${encodeURIComponent(task)}/${encodeURIComponent(pin.asset_id)}?version=${pin.version}`;
      const response = await fetch(path, { cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (!response.ok) throw new Error('ARTIFACT_UNAVAILABLE');
      const sample = parseDemo(await response.json(), pin);
      if (controller.signal.aborted) return;
      if (!sample) fail('Demo unavailable. The Artifacts revision does not match this approval or its sample JSON is invalid.');
      else load(sample);
    }
    void read().catch(() => {
      if (!controller.signal.aborted) fail('Demo unavailable. Artifacts could not open this task file. Check your sign-in and Artifacts access.');
    });
    return () => controller.abort();
  }, [task, pin.asset_id, pin.version, pin.sha256]);
  return <div className="min-w-0 space-y-4 p-4 text-slate-950 [overflow-wrap:anywhere] dark:text-slate-100 sm:p-5">
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="rounded-md bg-violet-100 px-2 py-1 font-medium text-violet-900 dark:bg-violet-950 dark:text-violet-200">Sample data</span>
      <span className={quiet}>Read-only · JSON v{pin.version} · {pin.sha256.slice(0,12)}</span>
    </div>
    {error ? <p role="alert" className="text-sm">{error}</p> : !demo
      ? <p role="status" className="text-sm">Opening demo…</p>
      : <>
        <h3 className="text-lg font-semibold tracking-tight">{demo.title}</h3>
        <div role="group" aria-label="Demo views" className={`flex flex-wrap gap-1 border-b pb-2 ${edge}`}>
          {demo.views.map(({label},i) => <button type="button" key={label} aria-pressed={i === view}
            className={`min-h-10 rounded-md px-3 text-sm font-medium ${i === view ? tones.info : quiet}`}
            onClick={() => select(i)}>{label}</button>)}
        </div>
        <SampleView key={view} view={demo.views[view]} />
      </>}
  </div>;
}

export function DemoButton({ task, pin, label, inline = false }: {
  task: string; pin: DemoReference; label: string; inline?: boolean;
}) {
  const [open, show] = useState(false);
  const content = open && <DemoContent key={`${task}:${pin.asset_id}:${pin.version}:${pin.sha256}`} task={task} pin={pin} />;
  return <div className="min-w-0">
    <button type="button" className={`${secondary} inline-flex min-h-10 items-center gap-2 text-sm`}
      aria-label={`${inline && open ? 'Hide' : 'Preview'} demo for ${label}`} aria-haspopup={inline ? undefined : 'dialog'}
      aria-expanded={inline ? open : undefined} onClick={() => show(!open)}>
      <PanelsTopLeft size={16} aria-hidden /> {inline && open ? 'Hide demo' : 'Preview demo'}
    </button>
    {inline ? content : open && <Modal title={`Demo · ${label}`} widthClass="max-w-4xl" onClose={() => show(false)}>
      {content}
    </Modal>}
  </div>;
}
