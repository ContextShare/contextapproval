import { expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ApprovalItem, Question } from '../src/lib/approval/contract';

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

export function revisionCases({bind, open, body, agent, submit, item, items, poll, foreign, attach, archive, disconnect, end}: {
  bind: (auth?: string) => Promise<Binding>;
  open: (b: Binding, changes?: Partial<Question>) => Promise<Prompt>;
  body: (p: Prompt, changes?: Partial<Question>) => object;
  agent: (b: object, auth?: Auth) => Promise<Response>;
  submit: (b: object) => Promise<Response>;
  item: (r: Promise<Response>) => Promise<ApprovalItem>;
  items: () => Promise<ApprovalItem[]>;
  disconnect: (p: Binding) => Promise<void>;
  end: (p: Binding) => Promise<Response>;
  poll: (p: Prompt, revision?: number) => Promise<Response>;
  foreign: string;
  attach: (p: Binding, task: string) => Promise<void>;
  archive: (p: Binding) => Promise<void>;
}) {
  const ask = (p: Prompt, revision: number, source_revision?: number) =>
    submit({...ref(p, revision), action:'clarify', text:'Please compare costs.', source_revision});
  const revise = (p: Prompt, revision: number) => agent({...p, action:'revise', revision,
    question:{...question, title:'Revision ' + (revision+1)}, response:'Costs include storage.'});
  const branch = (writer: Binding, source: Prompt, source_revision: number) => ({
    ...body({...writer, id:randomUUID()}), source_id:source.id, source_revision,
  });

  it('branches from the selected snapshot, then continues its lane without changing the API revision', async () => {
    const p = await open(await bind());
    expect((await ask(p,1,2)).status).toBe(409);
    expect((await ask(p,1,0)).status).toBe(400);
    await item(ask(p,1));
    expect(await item(revise(p,1))).toMatchObject({revision:2, revision_label:'2'});
    await item(ask(p,2,2));
    expect(await item(poll(p,2))).toMatchObject({
      state:'clarification', clarification_source:{revision:2,label:'2',question:{title:'Revision 2'}},
    });
    const first = await item(revise(p,2));
    expect(first).toMatchObject({state:'open',revision:3,revision_label:'2.1',decision:null});
    expect(await item(revise(p,2))).toEqual(first);
    expect((await ask(p,2,2)).status).toBe(409);
    expect((await submit({...answer(p,'index',3), source_revision:2})).status).toBe(400);
    await item(ask(p,3));
    expect(await item(revise(p,3))).toMatchObject({revision:4,revision_label:'2.2'});
    const back = await item(ask(p,4,3));
    expect(back).toMatchObject({revision:4,question:{title:'Revision 4'},
      clarification_source:{revision:3,label:'2.1',question:{title:'Revision 3'}}});
    const nested = await item(revise(p,4));
    expect(nested).toMatchObject({revision:5, revision_label:'2.1.1', decision:null});
    expect(nested.history.slice(0, first.history.length)).toEqual(first.history);
    expect(nested.clarification_source).toBeUndefined();
    expect((await submit(answer(p,'index',3))).status).toBe(409);
    await item(ask(p,5,2));
    expect(await item(revise(p,5))).toMatchObject({revision:6, revision_label:'2.3'});
    expect(await item(submit(answer(p,'index',6)))).toMatchObject({decision:{choice_id:'index'}});
  });

  it('starts fresh after delivery and keeps sibling numbers unique across waiters and retries', async () => {
    const writer = await bind();
    const p = await open(writer,{title:'Private old prompt'});
    const one = branch(writer,p,1);
    expect((await agent(one)).status).toBe(409);
    const saved = await item(submit(answer(p)));
    const decision_id = saved.decision!.id;
    const delivery = {...p,revision:1,decision_id};
    expect((await agent(one)).status).toBe(409);
    await item(agent({...delivery,action:'consume'}));
    expect((await agent(one)).status).toBe(409);
    const closed = await item(agent({...delivery,action:'ack'}));
    expect((await ask(p,1,1)).status).toBe(409);
    expect((await agent({...one, source_revision:2})).status).toBe(409);
    expect((await agent({...one, source_id:undefined})).status).toBe(400);
    expect((await agent({...one, source_revision:undefined})).status).toBe(400);
    expect((await agent({...one, id:p.id})).status).toBe(400);
    expect((await agent({...one, capabilities:[]})).status).toBe(400);
    const [fresh,retry] = await Promise.all([item(agent(one)), item(agent(one))]);
    expect(retry).toEqual(fresh);
    expect(fresh).toMatchObject({state:'open',revision:1,revision_label:'1.1',decision:null});
    expect(JSON.stringify(fresh)).not.toMatch(/Private old prompt|lineage/);
    expect(JSON.stringify(fresh)).not.toContain(p.id);
    const q = {...writer,id:fresh.id};
    expect((await agent({...q,action:'consume',revision:1,decision_id})).status).toBe(409);
    const siblings = await Promise.all([item(agent(branch(writer,p,1))),item(agent(branch(writer,p,1)))]);
    expect(siblings.map(r=>r.revision_label).sort()).toEqual(['1.2','1.3']);
    await item(ask(q,1));
    expect(await item(revise(q,1))).toMatchObject({revision:2, revision_label:'1.4'});
    await item(agent({...q,action:'cancel',revision:2}));
    expect(await item(agent(branch(writer,q,1)))).toMatchObject({revision:1, revision_label:'1.1.1'});
    expect(await item(poll(p))).toEqual(closed);
  });

  it('branches after the original run ends but not while its lease is merely offline', async () => {
    const original = await bind(), writer = await bind();
    const p = await open(original,{title:'Private offline prompt'});
    const answered = await open(original);
    const decision = (await item(submit(answer(answered)))).decision!;
    await attach(writer,p.task_id);
    const fresh = {...writer,task_id:p.task_id};
    const request = branch(fresh,p,1);
    await disconnect(original);
    const state = async (id: string) => (await items()).find(q=>q.id===id)?.state;
    expect(await state(p.id)).toBe('offline');
    expect((await agent(request)).status).toBe(409);
    expect((await agent(branch(fresh,answered,1))).status).toBe(409);

    await success(end(original));
    expect(await state(p.id)).toBe('cancelled');
    expect(await state(answered.id)).toBe('cancelled');
    const fork = await item(agent(request));
    expect(fork).toMatchObject({state:'open',revision:1,revision_label:'1.1',decision:null});
    expect(JSON.stringify(fork)).not.toContain('Private offline prompt');
    expect(await item(agent(request))).toEqual(fork);
    const next = await item(agent(branch(fresh,answered,1)));
    expect(next).toMatchObject({state:'open',revision_label:'1.1',decision:null});
    expect(JSON.stringify(next)).not.toContain(decision.id);
    expect((await agent({...fresh,id:next.id,action:'consume',revision:1,decision_id:decision.id})).status).toBe(409);
    expect((await submit(answer(p))).status).toBe(409);
  });

  it('checks the current source owner, task and session even on a recovered create', async () => {
    const p = await open(await bind());
    await item(agent({...p,action:'cancel',revision:1}));
    const writer = await bind(), outsider = await bind(foreign);
    expect((await agent(branch(outsider,p,1),foreign)).status).toBe(409);
    expect((await agent(branch(writer,p,1))).status).toBe(409);
    await attach(writer,p.task_id);
    const request = branch({...writer,task_id:p.task_id},p,1);
    expect(await item(agent(request))).toMatchObject({state:'open',revision_label:'1.1'});
    await archive(p);
    expect((await agent(request)).status).toBe(409);
  });
}
