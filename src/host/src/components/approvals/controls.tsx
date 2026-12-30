import { useMemo, useState } from 'react';
import { ExternalLink, PanelsTopLeft } from 'lucide-react';
import { Modal } from '@/components/modal';
import { ArtifactPreview, DemoThumbnail, HtmlThumbnail } from '@/components/artifact-preview';
import { usePinnedArtifact } from '@/components/pinned-artifact';
import { useComponentSettingsState } from '@/lib/use-component-settings';
import { previewLink, visualFor, type PreviewSource } from '@/lib/artifact-preview';
import type { ApprovalItem, AutoPolicy } from '@/lib/approval/contract';
export { parseDemo } from '@/lib/artifact-preview';
import { labels } from './inbox';

import { control, button, link, primary, quiet } from '@cdk/styles';

export { quiet, link };
export { primary };
export const input = control + ' w-full py-2';
export const secondary = button + ' bg-white text-slate-800 dark:bg-slate-900 dark:text-slate-100';

export function AutoApproval({policy,busy,save}:{
  policy:AutoPolicy; busy:boolean; save:(value:AutoPolicy)=>void;
}) {
  const [enabled,setEnabled]=useState(policy.enabled);
  const [value,setValue]=useState(String(policy.threshold));
  const threshold=Number(value);
  const valid=Number.isFinite(threshold) && threshold>0 && threshold<=1 && Number(threshold.toFixed(3))===threshold;
  const changed=enabled!==policy.enabled || threshold!==policy.threshold;
  return <details className="min-w-0 text-sm">
    <summary className="min-h-11 w-fit cursor-pointer py-3 font-medium">
      Auto-approval <span className={quiet}>· {policy.enabled ? 'Below '+policy.threshold : 'Off'}</span>
    </summary>
    <form className="flex flex-wrap items-center gap-x-5 gap-y-2" onSubmit={event=>{
      event.preventDefault();
      if (!busy && changed && valid) save({enabled,threshold,version:policy.version});
    }}>
      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2">
        <input type="checkbox" role="switch" checked={enabled} disabled={busy}
          onChange={event=>setEnabled(event.currentTarget.checked)}
          className="h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-slate-400 p-0.5 before:block before:size-5 before:rounded-full before:bg-white checked:bg-sky-700 checked:before:translate-x-5 focus-visible:outline-offset-2 disabled:opacity-60 dark:bg-slate-600 dark:checked:bg-sky-500" />
        Auto-approve across all sessions
      </label>
      <label className="inline-flex flex-wrap items-center gap-2">
        Uncertainty below
        <input type="number" required inputMode="decimal" min="0.001" max="1" step="0.001"
          value={value} disabled={busy} onChange={event=>setValue(event.currentTarget.value)}
          className={control+' min-h-11 w-28 text-base tabular-nums'} />
      </label>
      <button className={primary+' min-h-11'} disabled={!changed || !valid || busy} type="submit">Save</button>
      {!valid && <p role="alert" className="basis-full text-amber-800 dark:text-amber-300">Enter 0.001 to 1, with up to three decimal places.</p>}
      <p className={quiet+' basis-full max-w-prose leading-5'}>
        For new questions and revisions, the single most confident option wins if 1 minus its confidence is below the limit.
        Ties, sensitive decisions and required replies stay in your inbox. Automatic choices appear in History.
      </p>
    </form>
  </details>;
}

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


export function DemoButton({task, approval, pin, label, inline = false, thumbnail = false}: PreviewSource & {
  label: string; inline?: boolean; thumbnail?: boolean;
}) {
  const [open, show] = useState(false);
  const {settings,failed} = useComponentSettingsState();
  const enabled = settings?.components.some(component => component.id === 'contextartifacts' && component.enabled);
  const source = {task,approval,pin};
  const href = previewLink(source);
  const {doc,error,reload} = usePinnedArtifact(source, !!enabled && (thumbnail || open));
  const visual = useMemo(() => doc && visualFor(doc.file.name,doc.content), [doc]);
  if (failed || enabled === false) return <p className={quiet+' text-sm'} role="status">Artifacts preview unavailable.</p>;
  const status = error ? <p role="alert" className="text-sm">{error}{' '}
    <button type="button" className={link} onClick={reload}>Retry</button></p>
    : !doc ? <p role="status" className={quiet + ' text-sm'}>Opening demo…</p>
    : !visual ? <p role="alert" className="text-sm">Preview unavailable. This file needs supported sample JSON or HTML.</p> : null;
  const artifact = <a className={link + ' inline-flex min-h-9 items-center gap-1 text-xs'}
    target="_blank" rel="noopener noreferrer" href={href} aria-label={'Open ' + label + ' in Artifacts, version ' + pin.version}>
    Open in Artifacts · v{pin.version} <ExternalLink size={13} aria-hidden />
  </a>;
  const content = open && <div className="min-w-0 space-y-3 p-3 [overflow-wrap:anywhere] sm:p-4">
    {visual ? <ArtifactPreview key={href} visual={visual} /> : status}
    <div className={'flex flex-wrap items-center justify-between gap-x-3 text-xs ' + quiet}>
      <span>{doc?.file.name} · Read only · v{pin.version} · {pin.sha256.slice(0,12)}</span>
      {!inline && artifact}
    </div>
  </div>;
  return <div className="min-w-0">
    {thumbnail && visual?.kind === 'html' && <HtmlThumbnail html={visual.html} />}
    <button type="button" className={thumbnail ? 'group block w-full rounded-xl text-left focus-visible:outline-sky-500' :
        secondary + ' inline-flex min-h-10 items-center gap-2 text-sm'}
      aria-label={(inline && open ? 'Hide' : 'Preview') + ' demo for ' + label} aria-haspopup={inline ? undefined : 'dialog'}
      aria-expanded={inline ? open : undefined} onClick={() => show(!open)}>
      {thumbnail && visual?.kind === 'demo' && <DemoThumbnail page={visual.page} />}
      <span className={thumbnail ? 'mt-1 inline-flex min-h-9 items-center gap-2 text-sm font-medium text-sky-800 group-hover:underline dark:text-sky-300' : 'contents'}>
        <PanelsTopLeft size={16} aria-hidden /> {inline && open ? 'Hide demo' : 'Preview demo'}
      </span>
    </button>
    {thumbnail && !open && status}
    <div className="flex flex-wrap items-center justify-between gap-x-3">
      {artifact}
      {thumbnail && visual && <span className={quiet + ' text-xs'}>
        {visual.kind === 'html' ? 'Isolated HTML' : 'Interactive · Sample data'}
      </span>}
    </div>
    {inline ? content : open && <Modal title={'Demo · ' + label} widthClass="max-w-5xl" onClose={() => show(false)}>
      {content}
    </Modal>}
  </div>;
}
