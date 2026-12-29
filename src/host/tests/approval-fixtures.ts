import { expect } from 'vitest';
import { NextRequest } from 'next/server';
import { randomBytes } from 'node:crypto';
import type { Question } from '../src/lib/approval/contract';

export type Browser = {sessionValue: string; csrfValue: string};
export type Auth = Browser | string;
export type Binding = {native_id: string; run_id: string; session_id: string; task_id: string};
export type Prompt = Binding & {id: string};
type Revision = {id: string; revision: number};
type Default = Revision & {choice_id: string};
export type Preview = {preview_id: string; eligible: Default[]; skipped: {id: string; reason: string}[]};
export const question: Question = {
  title: 'How should the fallback query run?', where: 'Search, fallback query',
  why: 'Index is optional', how: 'Test a restored database', context: 'Evaluate query cost and recall.',
  impact: 'normal', urgency: 'normal', recommended_id: 'bounded',
  options: [
    {id: 'bounded', label: 'Limit SQL rows', advantage: 'Small change', drawback: 'Lower recall', confidence: 0.55},
    {id: 'index', label: 'Full text', advantage: 'Better recall', drawback: 'Index cost', confidence: 0.45},
  ],
};
export const caps = ['decision.wait.v1', 'decision.clarify.v1'];
export const credential = () => 'pcpi_' + randomBytes(32).toString('hex');
export const ref = ({id}: Prompt, revision = 1) => ({id, revision});
export const answer = (p: Prompt, choice_id = 'bounded', revision = 1) => ({
  ...ref(p, revision), action: 'answer', choice_id, reason: 'Reviewed cost and recall',
});

export function request(path: string, auth?: Auth, body?: object) {
  const headers: Record<string, string> = {'content-type': 'application/json'};
  if (typeof auth === 'string') headers.authorization = `Bearer ${auth}`;
  else if (auth) {
    headers.cookie = `__Host-pcp_session=${auth.sessionValue}`;
    headers['x-pcp-csrf'] = auth.csrfValue;
  }
  return new NextRequest('https://pcp.test/api/v1/' + path, {
    method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
  });
}

export async function success<T>(result: Promise<Response>): Promise<T> {
  const res = await result;
  const body = await res.json();
  expect(res.status, body.code).toBe(200);
  return body;
}
