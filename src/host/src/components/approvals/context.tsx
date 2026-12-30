'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, MessageSquare, RefreshCw } from 'lucide-react';
import { z } from 'zod';
import { watchPageIdentity } from '@/components/account-snapshot';
import { uiAuthHeaders } from '@/lib/client-auth';
import { diagnosticMessage } from '@/lib/logging';
import { link, quiet, secondary } from './controls';
import { formatTime } from './inbox';

const contextSchema = z.object({
  id: z.string().uuid(), title: z.string(), session_id: z.string().min(1),
  message: z.object({
    ordinal: z.number().int(), role: z.string(), content: z.string(),
    observed_at: z.string().refine(value => Number.isFinite(Date.parse(value))),
  }).nullable(),
});
type Context = z.infer<typeof contextSchema>;
const unavailable = 'This message is unavailable. Check your access to the question and session.';
const failure = (cause: string) => diagnosticMessage({
  consequence: 'Unable to load the latest message', moduleProcess: 'Approval / session context', cause,
});

export function ApprovalContext({ id }: { id: string }) {
  const [result, setResult] = useState<Context | string | null>(null);
  const refresh = useRef<() => void>();
  useEffect(() => {
    let pending: AbortController | undefined;
    let timer: number | undefined;
    function cancel() {
      if (!pending) return;
      window.clearTimeout(timer);
      pending.abort();
      pending = undefined;
    }
    function clear() { cancel(); setResult(null); }
    const identity = watchPageIdentity(clear);

    async function load() {
      if (document.hidden) return clear();
      if (pending || !identity.current()) return;
      if (!contextSchema.shape.id.safeParse(id).success) return setResult(unavailable);
      setResult(null);
      const controller = pending = new AbortController();
      const current = () => pending === controller && !document.hidden && identity.current();
      timer = window.setTimeout(() => {
        if (!current()) return;
        cancel();
        setResult(failure('request timed out after 15 seconds'));
      }, 15_000);
      try {
        const response = await fetch(`/api/v1/approvals/${encodeURIComponent(id)}/context`, {
          headers: uiAuthHeaders(), cache: 'no-store', redirect: 'error', signal: controller.signal,
        });
        if (!current()) return;
        if (response.status === 401) return window.location.replace('/login?next=' + encodeURIComponent(window.location.pathname));
        if (!response.ok) return setResult(response.status === 403 || response.status === 404
          ? unavailable : failure(`HTTP ${response.status}`));
        const parsed = contextSchema.safeParse(await response.json());
        if (current()) setResult(parsed.success && parsed.data.id === id ? parsed.data : failure('unexpected context response'));
      } catch {
        if (current()) setResult(failure('request or response failed'));
      } finally {
        if (pending === controller) {
          window.clearTimeout(timer);
          pending = undefined;
        }
      }
    }

    // A hidden page drops private text. Only a return to the page or an explicit refresh reads it again.
    const options = { signal: identity.signal };
    document.addEventListener('visibilitychange', load, options);
    window.addEventListener('pagehide', clear, options);
    window.addEventListener('pageshow', event => { if (event.persisted) void load(); }, options);
    refresh.current = load;
    void load();
    return () => { identity.close(); cancel(); refresh.current = undefined; };
  }, [id]);

  const data = typeof result === 'string' ? null : result;
  const message = data?.message;
  return <div className="space-y-4 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
      <a className={`${link} inline-flex min-h-10 items-center gap-1`} href={`/approvals?id=${encodeURIComponent(id)}`}>
        <ArrowLeft size={16} aria-hidden="true" /> Back to question
      </a>
      <button type="button" className={secondary} disabled={result === null} aria-label="Refresh latest message" onClick={() => refresh.current?.()}>
        <RefreshCw size={16} aria-hidden="true" className={result === null ? 'animate-spin' : ''} /> Refresh
      </button>
    </div>
    <header className="space-y-1">
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Latest message</h1>
      {data && <p className={`text-sm ${quiet}`} dir="auto">{data.title}</p>}
    </header>
    {result === null && <p role="status" className={quiet}>Loading the latest message…</p>}
    {typeof result === 'string' && <p role="alert"
      className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
      {result}
    </p>}
    {data && <article aria-label="Latest session message" className="rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-x-4 border-b border-slate-200 px-4 py-1 text-sm dark:border-slate-800 sm:px-6">
        {message && <div className="flex flex-wrap items-center gap-x-2 py-2" role="status">
          <strong className="font-semibold capitalize" dir="auto">{message.role}</strong>
          <span className={`tabular-nums ${quiet}`}>#{message.ordinal}</span>
          <time dateTime={message.observed_at} className={`text-xs ${quiet}`}>{formatTime(message.observed_at)}</time>
        </div>}
        <a className={`${link} inline-flex min-h-10 items-center gap-1.5`} href={`/dashboard?session=${encodeURIComponent(data.session_id)}`}>
          <MessageSquare size={15} aria-hidden="true" /> Open session
        </a>
      </header>
      {message
        ? <p dir="auto" className="whitespace-pre-wrap p-4 text-[15px] leading-7 sm:p-6">{message.content || 'This message has no text.'}</p>
        : <p role="status" className={`p-4 sm:p-6 ${quiet}`}>No messages recorded yet.</p>}
    </article>}
  </div>;
}
