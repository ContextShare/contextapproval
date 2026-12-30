import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { TestSql } from './isolated-postgres';
import { NextRequest } from 'next/server';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ApprovalItem, AutoPolicy, Question } from '../src/lib/approval/contract';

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
const caps = ['decision.wait.v1', 'decision.clarify.v1'];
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

export const newPrompt = (binding: Binding): Prompt => ({...binding, id: randomUUID()});
export const body = (p: Prompt, patch: Partial<Question> = {}) => ({
  ...p, action: 'create', capabilities: caps, expires_at: new Date(Date.now() + 3600000).toISOString(),
  question: {...question, ...patch},
});
export const branchBody = (p: Prompt, source: Prompt, source_revision = 1) => ({
  ...body(p), source_id: source.id, source_revision,
});
export const clarify = (p: Prompt, text: string, revision = 1, source_revision?: number) =>
  ({...ref(p, revision), action: 'clarify', text, source_revision});
export const claimRequest = (p: Prompt, decision_id: string, revision = 1) =>
  ({...p, action: 'consume', revision, decision_id});
export const reviewRequest = (...prompts: Prompt[]) => ({action: 'preview', items: prompts.map(p => ref(p))});
export const confirmation = ({preview_id, eligible}: Preview) => ({action: 'confirm', preview_id, items: eligible});
type Reviewed = {accepted: string[]; skipped: Preview['skipped']};

// Vitest collects all case groups before beforeAll creates the isolated database and browser sessions.
export function approvalWorkflow(routes: {
  clients: () => {db: TestSql; owner: Browser; secondTab: Browser; stranger: Browser};
  token: string;
  otherDevice: string;
  foreign: string;
  bind: (auth?: string) => Promise<Binding>;
  end: (p: Binding) => Promise<Response>;
  agent: (b: object, auth?: Auth) => Promise<Response>;
  submit: (b: object, auth?: Auth) => Promise<Response>;
  inbox: (auth?: Auth) => Promise<Response>;
  setApproval: (enabled: boolean) => Promise<unknown>;
}) {
  const {agent, submit, inbox, token} = routes;
  const item = async (res: Promise<Response>) => (await success<{item: ApprovalItem}>(res)).item;
  const items = async (auth?: Auth) => (await success<{items: ApprovalItem[]}>(inbox(auth))).items;
  const poll = (p: Prompt, revision = 1, auth: Auth = token) => agent({...p, action: 'poll', revision}, auth);
  const open = async (binding: Binding, patch: Partial<Question> = {}, auth = token) => {
    const p = newPrompt(binding);
    expect(await item(agent(body(p, patch), auth))).toMatchObject({...p, state: 'open', revision: 1});
    return p;
  };
  const previewFor = (...prompts: Prompt[]) => success<Preview>(submit(reviewRequest(...prompts)));
  const concurrentRetries = (payload: object) => Promise.all([item(agent(payload)), item(agent(payload))]);
  return {...routes, item, items, poll, open, previewFor, concurrentRetries};
}
export type ApprovalWorkflow = ReturnType<typeof approvalWorkflow>;

export function revisionCases({
  clients, bind, open, agent, submit, item, items, poll, foreign, end, concurrentRetries,
}: ApprovalWorkflow) {
  const attach = async (writer: Binding, task: string) => {
    await clients().db`UPDATE sessions SET task_id=${task} WHERE id=${writer.session_id}`;
  };
  const ask = (p: Prompt, revision: number, source_revision?: number) =>
    submit(clarify(p, 'Please compare costs.', revision, source_revision));
  const revise = (p: Prompt, revision: number) => agent({...p, action:'revise', revision,
    question:{...question, title:'Revision ' + (revision+1)}, response:'Costs include storage.'});
  const branch = (writer: Binding, source: Prompt, revision: number) => branchBody(newPrompt(writer), source, revision);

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
    const delivery = claimRequest(p, decision_id);
    expect((await agent(one)).status).toBe(409);
    await item(agent(delivery));
    expect((await agent(one)).status).toBe(409);
    const closed = await item(agent({...delivery,action:'ack'}));
    expect((await ask(p,1,1)).status).toBe(409);
    expect((await agent({...one, source_revision:2})).status).toBe(409);
    expect((await agent({...one, source_id:undefined})).status).toBe(400);
    expect((await agent({...one, source_revision:undefined})).status).toBe(400);
    expect((await agent({...one, id:p.id})).status).toBe(400);
    expect((await agent({...one, capabilities:[]})).status).toBe(400);
    const [fresh,retry] = await concurrentRetries(one);
    expect(retry).toEqual(fresh);
    expect(fresh).toMatchObject({state:'open',revision:1,revision_label:'1.1',decision:null});
    expect(JSON.stringify(fresh)).not.toMatch(/Private old prompt|lineage/);
    expect(JSON.stringify(fresh)).not.toContain(p.id);
    const q = {...writer,id:fresh.id};
    expect((await agent(claimRequest(q, decision_id))).status).toBe(409);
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
    await clients().db`UPDATE session_writer_locks SET expires_at=clock_timestamp() WHERE session_id=${original.session_id}`;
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
    expect((await agent(claimRequest({...fresh,id:next.id}, decision.id))).status).toBe(409);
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
    await clients().db`UPDATE sessions SET archived=true WHERE id=${p.session_id}`;
    expect((await agent(request)).status).toBe(409);
  });
}

export function reviewCases({clients, bind, open, agent, submit, item, items, poll, previewFor}: ApprovalWorkflow) {
  it('previews only reviewed defaults and reports races per item, excluding late arrivals and restricted choices', async () => {
    const {db, secondTab, stranger} = clients();
    const key = await bind();
    const normal = await open(key), changed = await open(key), expired = await open(key);
    const restricted = await open(key, {impact: 'destructive'}), security = await open(key, {impact: 'security'});
    const none = await open(key, {recommended_id: null}), pending = await open(key), answered = await open(key);
    await item(submit(clarify(pending, 'What about retention?')));
    await item(submit(answer(answered, 'index')));
    const selected = [normal, changed, expired, restricted, security, none, pending, answered];
    const preview = await previewFor(...selected);
    expect(preview.eligible).toHaveLength(3);
    expect(preview.eligible).toEqual(expect.arrayContaining(
      [normal, changed, expired].map(p => ({...ref(p), choice_id: 'bounded'}))
    ));
    expect(preview.skipped.map(s => s.id).sort()).toEqual([restricted, security, none, pending, answered].map(p => p.id).sort());
    expect((await item(poll(normal))).decision).toBeNull();

    const late = await open(key);
    const confirm = confirmation(preview);
    expect((await submit({...confirm, items: [...confirm.items, {...ref(late), choice_id: 'bounded'}]})).status).toBe(409);
    expect((await submit({...confirm, items: confirm.items.map(row => ({...row, choice_id: 'index'}))})).status).toBe(409);
    expect([403, 404, 409]).toContain((await submit(confirm, stranger)).status);
    expect((await item(poll(normal))).decision).toBeNull();

    await item(submit(clarify(changed, 'Please check the latest migration.'), secondTab));
    await item(agent({...changed, revision: 1, action: 'revise', question, response: 'Checked the new migration.'}));
    await db`UPDATE approval_questions SET expires_at = now() - interval '1 minute' WHERE id = ${expired.id}`;
    const result = await success<Reviewed>(submit(confirm));
    expect(result.accepted).toEqual([normal.id]);
    expect(result.skipped.map(s => s.id).sort()).toEqual([changed.id, expired.id].sort());
    expect((await submit(confirm)).status).toBe(409);
    const rows = await items();
    const lookup = (p: Prompt) => rows.find(q => q.id === p.id);
    expect(lookup(normal)).toMatchObject({state: 'answered', decision: {choice_id: 'bounded'}});
    expect(lookup(answered)?.decision?.choice_id).toBe('index');
    expect(lookup(expired)?.state).toBe('expired');
    expect(lookup(changed)?.revision).toBe(2);
    for (const p of [late, changed, restricted, security, none, pending, expired]) expect(lookup(p)?.decision).toBeNull();
    expect((await submit(answer(expired))).status).toBe(409);
  });

  it('rejects expired previews and duplicate item lists, and rechecks session authority at confirmation', async () => {
    const {db} = clients();
    const a = await open(await bind()), b = await open(await bind());
    expect((await submit(reviewRequest(a, a))).status).toBe(400);
    const preview = await previewFor(a, b);
    await db`UPDATE approval_previews SET expires_at = now() - interval '1 minute' WHERE id = ${preview.preview_id}`;
    expect((await submit(confirmation(preview))).status).toBe(409);
    const next = await previewFor(a, b);
    await db`UPDATE sessions SET archived = true WHERE id = ${b.session_id}`;
    const confirmed = await success<Reviewed>(submit(confirmation(next)));
    expect(confirmed.accepted).toEqual([a.id]);
    expect(confirmed.skipped.map(row => row.id)).toEqual([b.id]);
    expect(await db`SELECT decision FROM approval_questions WHERE id = ${b.id}`).toMatchObject([{decision: null}]);
  });

  it('fences an answered question when the session moves away and back, even with the old lease', async () => {
    const {db} = clients();
    const p = await open(await bind()), destination = await bind();
    const decision = (await item(submit(answer(p)))).decision!;
    await db`UPDATE sessions SET task_id = ${destination.task_id} WHERE id = ${p.session_id}`;
    await db`UPDATE sessions SET task_id = ${p.task_id} WHERE id = ${p.session_id}`;
    const result = await agent(claimRequest(p, decision.id));
    expect([403, 404, 409]).toContain(result.status);
    expect(await db`SELECT state FROM approval_questions WHERE id = ${p.id}`).toMatchObject([{state: 'cancelled'}]);
  });

  it('retires a deleted question ID so stale single and bulk reviews cannot authorize a new wait', async () => {
    const {db, owner, secondTab} = clients();
    const original = await open(await bind());
    const preview = await previewFor(original);
    expect(preview.eligible).toHaveLength(1);
    const session = await import('../src/app/api/v1/sessions/[id]/route');
    const source = request('sessions/' + original.session_id, owner);
    const deletion = new NextRequest(source.url, {method: 'DELETE', headers: source.headers});
    expect((await session.DELETE(deletion, {params: {id: original.session_id}})).status).toBe(200);
    expect(await db`SELECT id FROM approval_questions WHERE id=${original.id}`).toHaveLength(0);
    expect(await db`SELECT 1 FROM approval_request_ids WHERE id_hash=sha256(uuid_send(${original.id}::uuid))`).toHaveLength(1);

    const binding = await bind();
    const replacement = {title: 'Apply a different default to a different task?'};
    const collision = await agent(body({...binding, id: original.id.toUpperCase()}, replacement));
    expect(collision.status).toBe(403);
    expect((await collision.json()).code).toBe('NOT_BOUND_TO_WAITER');
    const fresh = await open(binding, replacement);
    expect((await submit(answer(original), secondTab)).status).toBe(404);
    const result = await success<Reviewed>(submit(confirmation(preview)));
    expect(result.accepted).toEqual([]);
    expect(result.skipped.map(entry => entry.id)).toEqual([original.id]);
    expect(await item(poll(fresh))).toMatchObject({state: 'open', decision: null});
  });

  it('permits just one confirmation of a preview when two tabs race', async () => {
    const {secondTab} = clients();
    const key = await bind();
    const a = await open(key), b = await open(key);
    const preview = await previewFor(a, b);
    const confirm = confirmation(preview);
    const attempts = await Promise.all([submit(confirm), submit(confirm, secondTab)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
    for (const p of [a, b]) {
      const row = await item(poll(p));
      expect(row.decision?.choice_id).toBe(question.recommended_id);
      expect(row.history.filter(h => h.action === 'bulk_answer')).toHaveLength(1);
    }
  });
}

export function policyCases({
  clients, bind, open, agent, submit, inbox, item, items, poll, token, otherDevice, foreign, setApproval, previewFor, concurrentRetries,
}: ApprovalWorkflow) {
  const policy = async (auth?: Auth) => (await success<{auto_approval:AutoPolicy}>(inbox(auth))).auto_approval;
  const change = (version:number,enabled:boolean,threshold=.5,auth?:Auth) =>
    submit({action:'set_auto_approval',version,enabled,threshold},auth);
  async function toggle(enabled:boolean,threshold=.5) {
    const next=change((await policy()).version,enabled,threshold);
    return (await success<{auto_approval:AutoPolicy}>(next)).auto_approval;
  }

  it('keeps auto-approval off by default and serializes authenticated account edits across tabs', async () => {
    const {db, owner, secondTab, stranger} = clients();
    const defaults={enabled:false,threshold:.5,version:0};
    expect(await policy()).toEqual(defaults);
    expect(await policy(stranger)).toEqual(defaults);
    const {createWebSession}=await import('../src/lib/web-session');
    const recovery=await createWebSession('owner',new Date(),{method:'recovery'});
    expect((await change(0,true,.5,recovery)).status).toBe(403);
    expect((await change(0,true,.5,{...owner,csrfValue:'other'})).status).toBe(403);
    expect((await change(0,true,.5,token)).status).toBe(401);
    expect((await change(0,true,.0001)).status).toBe(400);
    expect((await submit({action:'set_auto_approval',...defaults,owner_id:'other'})).status).toBe(400);
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP','blocked');
    try {
      expect((await change(0,true)).status).toBe(403);
      expect(await policy()).toBeUndefined();
    } finally {vi.stubEnv('PCP_OIDC_REQUIRED_GROUP','');}
    expect(await policy()).toEqual(defaults);
    try {
      const replies=await Promise.all([change(0,true,.5),change(0,true,.3,secondTab)]);
      expect(replies.map(response=>response.status).sort()).toEqual([200,409]);
      const current=await policy();
      expect(current).toEqual({version:1,enabled:true,threshold:replies[0].ok ? .5 : .3});
      expect(await policy(secondTab)).toEqual(current);
      expect(await policy(stranger)).toEqual(defaults);
      expect(await db`SELECT details_json FROM events WHERE action='approval.auto_policy_changed' AND actor='user:owner'`)
        .toEqual([{details_json:{previous:defaults,current}}]);
      const migration=readFileSync('drizzle/074_approval_auto_policy.sql','utf8');
      await db.unsafe(migration);
      await db.unsafe(migration);
      expect(await policy()).toEqual(current);
    } finally {await toggle(false);}
  });

  it('answers a new qualifying request exactly once across retries and retains the policy through delivery', async () => {
    const {db, owner} = clients();
    const binding=await bind(), tablet=await bind(otherDevice), other=await bind(foreign);
    const old=newPrompt(binding), original=body(old);
    expect((await item(agent(original))).state).toBe('open');
    const setting=await toggle(true);
    try {
      await db`INSERT INTO notification_settings(id,user_id,provider,bark_key,subscriptions)
        VALUES ('web','owner','web',NULL,ARRAY['approval.requested'])`;
      const manual=await open(binding,{manual_only:true});
      expect(await db`SELECT 1 FROM notification_inbox WHERE user_id='owner' AND object_id=${manual.id}`).toHaveLength(1);
      // A replay or poll of an existing question is never a new grant.
      expect((await item(agent(original))).state).toBe('open');
      expect((await item(poll(old))).decision).toBeNull();
      const p=newPrompt(binding), create=body(p,{recommended_id:'index'});
      const [first,retry]=await concurrentRetries(create);
      expect(first).toEqual(retry);
      const snapshot={...setting,confidence:.55,uncertainty:.45};
      expect(first).toMatchObject({state:'answered',decision:{source:'auto_approval',choice_id:'bounded',
        reason:'Automatically selected by the account policy.',auto_approval:snapshot}});
      expect(first.uncertainty).toBeGreaterThan(.99);
      expect(first.history.map(row=>row.action)).toEqual(['create','auto_answer']);
      expect(first.history[1]).toMatchObject({actor:'policy:owner',revision:1,text:'bounded',auto_approval:snapshot});
      expect(first.history[1].at).toBe(first.decision!.at);
      expect((await submit(answer(p,'index'))).status).toBe(409);
      expect(await db`SELECT 1 FROM notification_inbox WHERE object_id=${p.id}`).toHaveLength(0);
      expect(await db`SELECT 1 FROM notification_deliveries WHERE object_id=${p.id}`).toHaveLength(0);
      const {GET}=await import('../src/app/api/v1/tasks/[id]/approvals/route');
      const taskHistory=await success<{items:{id:string;answer:string;automatic?:boolean}[]}>(GET(
        request('tasks/'+p.task_id+'/approvals',owner),{params:{id:p.task_id}}));
      expect(taskHistory.items.find(row=>row.id===p.id)).toMatchObject({answer:'Limit SQL rows',automatic:true});
      const second=await item(agent(body(newPrompt(tablet),{recommended_id:null}),otherDevice));
      expect(second.decision).toMatchObject({choice_id:'bounded',auto_approval:snapshot});
      await open(other,{},foreign);
      await toggle(false,.2);
      expect(await item(agent(create))).toEqual(first);
      const delivery = claimRequest(p, first.decision!.id);
      expect((await agent(delivery,otherDevice)).status).not.toBe(200);
      expect((await item(agent(delivery))).state).toBe('claimed');
      const consumed=await item(agent({...delivery,action:'ack'}));
      expect(consumed).toMatchObject({state:'consumed',decision:first.decision});
      expect(await item(agent({...delivery,action:'ack'}))).toEqual(consumed);
      expect(consumed.history.filter(e=>e.action==='auto_answer')).toHaveLength(1);
      expect((await items()).find(row=>row.id===p.id)?.decision).toEqual(first.decision);
      await open(binding);
    } finally {
      await db`DELETE FROM notification_settings WHERE id='web' AND user_id='owner'`;
      await toggle(false);
    }
  });

  it('keeps sensitive, local, tied, threshold-bound and free-text decisions with their reviewers', async () => {
    const binding=await bind();
    await toggle(true,.2);
    try {
      const options=question.options.map((option,i)=>({...option,confidence:i ? .2 : .8}));
      await open(binding,{options});
      await toggle(true,.8);
      await open(binding,{options:options.map(o=>({...o,confidence:.5}))});
      const restricted=[
        await open(binding,{impact:'security'}),await open(binding,{impact:'destructive'}),
        await open(binding,{manual_only:true}),
        await open(binding,{options:[{...options[0],label:'Other (write in your answer)'},options[1]]}),
        await open(binding,{options:[{...options[0],requires_text:true},options[1]]}),
      ];
      const local=await item(agent({...body(newPrompt(binding)),capabilities:[]}));
      expect(local).toMatchObject({state:'local',decision:null});
      const preview=await previewFor(...restricted);
      expect(preview.eligible).toEqual([]);
      const text=restricted[4];
      expect((await submit({...answer(text),reason:' '})).status).toBe(400);
      expect((await item(poll(text))).decision).toBeNull();
      const handled=await item(submit(answer(text)));
      expect(handled.history.at(-1)).toMatchObject({action:'answer',actor:'user:owner'});
      expect(handled.decision?.auto_approval).toBeUndefined();
    } finally {await toggle(false);}
  });

  it('waits for a requested clarification, then checks a qualifying new revision once under the live policy', async () => {
    const p=await open(await bind());
    await item(submit(clarify(p, 'Show the cost.')));
    const setting=await toggle(true);
    try {
      expect(await item(poll(p))).toMatchObject({state:'clarification',decision:null});
      const revise={...p,action:'revise',revision:1,question:{...question,context:'Less than 50 ms.'},
        response:'The bound is 50 ms.'};
      const [saved,retry]=await concurrentRetries(revise);
      expect(retry).toEqual(saved);
      expect(saved).toMatchObject({revision:2,state:'answered',clarification:null,
        decision:{choice_id:'bounded',auto_approval:{...setting,uncertainty:.45}}});
      expect(saved.history.map(event=>event.action)).toEqual(['create','clarify','revise','auto_answer']);
      expect(saved.history.at(-1)?.revision).toBe(2);
      expect((await agent({...revise,response:'Changed'})).status).toBe(409);
      expect(await item(poll(p,2))).toEqual(saved);
      await setApproval(false);
      try {
        expect((await change(setting.version,true)).status).toBe(503);
        expect((await agent(body(newPrompt(p)))).status).toBe(503);
        expect(await item(poll(p,2))).toEqual(saved);
      } finally {await setApproval(true);}
    } finally {await toggle(false);}
  });
}
