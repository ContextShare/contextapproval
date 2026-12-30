'use client';

import { Pager } from '@cdk/pager';
import { useVisibleRead } from '@cdk/visible-read';
import { useState } from 'react';
import { breakGlassToken, csrfCookie, uiAuthHeaders } from '@/lib/client-auth';
import type { ApprovalState } from '@/lib/approval/contract';
import { LatestMessageLink, link, quiet, secondary, Status } from '@/components/approvals/controls';
import { formatTime } from '@/components/approvals/inbox';

type Page = {
  page: number; has_more: boolean;
  items: { id: string; state: ApprovalState; title: string; answer: string | null; at: string; automatic?: boolean }[];
};

export function TaskApprovalHistory({taskId}: {taskId: string}) {
  // Changing tasks must clear the previous owner's rows before the next paint.
  return <History key={taskId} taskId={taskId} />;
}

function History({taskId}: {taskId: string}) {
  const [page, setPage] = useState(1);
  const url = '/api/v1/tasks/' + encodeURIComponent(taskId) + '/approvals?page=' + page;
  const { data: result, failed, refresh } = useVisibleRead<Page | string>(url, async signal => {
    const csrf = csrfCookie();
    const current = () => !!csrf && csrf === csrfCookie() && !breakGlassToken();
    const denied = { data: 'Only the signed-in task owner can see these approvals.', current: () => true };
    if (!current()) return denied;
    const response = await fetch(url, { headers: uiAuthHeaders(), cache: 'no-store', redirect: 'error', signal });
    const data: Page = await response.json();
    if (!current() || [401,403,404].includes(response.status)) return denied;
    if (response.status === 503) return { data: 'Approvals are disabled.', current };
    if (!response.ok || data.page !== page || !Array.isArray(data.items)) throw Error();
    return { data, current };
  }, { refreshOnFocus: true });
  const error = failed ? 'Could not load task approvals.' : typeof result === 'string' ? result : '';
  const data = typeof result === 'string' ? undefined : result;

  return <div className="space-y-2 py-2 text-sm [overflow-wrap:anywhere]">
    {error ? <div role="alert" className="flex flex-wrap items-center gap-2">
      {error}<button type="button" className={link} onClick={refresh}>Retry</button>
    </div> : !data ? <p role="status">Loading approvals…</p> : <>
      {!data.items.length && <p className={quiet}>{page === 1 ? 'No approvals for this task.' : 'No more approvals.'}</p>}
      <ol className="divide-y divide-slate-200 dark:divide-slate-800">
        {data.items.map(row => <li key={row.id} className="space-y-1 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <a className={link + ' min-w-0 flex-1 basis-48'} href={'/approvals?id=' + encodeURIComponent(row.id)} dir="auto">{row.title}</a>
            <Status state={row.state} />
          </div>
          {row.answer && <p>{row.automatic ? 'Auto-approved' : 'Selected'} <bdi className="font-medium">{row.answer}</bdi></p>}
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <time className={quiet + ' text-xs'} dateTime={row.at}>{row.answer ? 'Decided' : 'Updated'} {formatTime(row.at)}</time>
            <LatestMessageLink id={row.id} title={row.title} />
          </div>
        </li>)}
      </ol>
      <Pager label="Approval history" page={page} compact={false} hasMore={data.has_more}
        buttonClassName={secondary} change={setPage} />
    </>}
  </div>;
}
