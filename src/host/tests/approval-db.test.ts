import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ApprovalItem, AutoPolicy, Question } from '../src/lib/approval/contract';
import { htmlCases } from './approval-html-fixtures';

import {
  type Browser, type Auth, type Binding, type Prompt, type Preview, question, caps, credential, ref, answer, request, success, revisionCases
} from './approval-fixtures';

const base = process.env.PCP_TEST_DATABASE_URL;
const url = base ? new URL(base) : undefined;
const enabled = url && /test/i.test(url.pathname) && (
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || /^pcp-dbtest-(?:\d+|local)-\d+-db$/.test(url.hostname)
);
describe.skipIf(!enabled)('Approval inbox and bound local waiter (PostgreSQL)', () => {
  let db: ReturnType<typeof postgres>;
  let lifecycle: typeof import('../src/app/api/v1/plugin/lifecycle/route');
  let plugin: typeof import('../src/app/api/v1/plugin/approvals/route');
  let approvals: typeof import('../src/app/api/v1/approvals/route');
  let context: typeof import('../src/app/api/v1/approvals/[id]/context/route');
  let owner: Browser, secondTab: Browser, stranger: Browser;
  const token = credential(), otherDevice = credential(), foreign = credential();
  const database = 'pcp_test_approval_' + randomUUID().replaceAll('-', '');
  let created = false;

  async function device(id: string, secret: string, user = 'owner') {
    const hash = createHash('sha256').update(secret).digest('hex');
    await db`INSERT INTO plugin_instances (id, owner_user_id, device_id, label, token_hash, desired_config, credential_expires_at)
      VALUES (${id}, ${user}, ${id}, ${id}, ${hash}, '{"schema_version":1,"sync_enabled":true,"poll_seconds":30}', now() + interval '1 day')`;
  }

  beforeAll(async () => {
    if (!url || !enabled) throw new Error('Cannot test Approval: database setup / safety check - expected disposable PostgreSQL');
    const admin = postgres(url.toString(), {max: 1});
    try {
      await admin.unsafe(`CREATE DATABASE "${database}"`);
      created = true;
    } finally { await admin.end(); }
    url.pathname = '/' + database;
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', '');
    vi.stubEnv('PCP_BREAK_GLASS_ADMIN_LOGIN', '0');
    vi.stubEnv('PCP_APPROVAL_ENABLED', 'true');
    vi.stubEnv('PCP_ARTIFACTS_ENABLED', 'true');
    vi.stubEnv('PCP_STATS_ENABLED', 'true');
    vi.stubEnv('PCP_APP_URL', 'https://pcp.test');
    vi.stubEnv('PCP_INSTANCE_SECRET', randomBytes(32).toString('hex'));
    db = postgres(url.toString(), {onnotice: () => {}});
    const env = {...process.env, PCP_ADMIN_TOKEN: randomBytes(32).toString('hex')};
    execFileSync(process.execPath, ['scripts/deploy-init.js'], {env, stdio: 'pipe', timeout: 20000});
    expect(await db`SELECT to_regclass('approval_questions') AS relation`).toMatchObject([{relation: 'approval_questions'}]);
    const {ensureDatabaseSchema} = await import('../src/lib/setup-schema');
    await ensureDatabaseSchema();
    await db`INSERT INTO users (id, oidc_issuer, oidc_sub, display_name) VALUES
      ('owner', 'https://id.test', 'one', 'Owner'), ('other', 'https://id.test', 'two', 'Other')`;
    expect(await db`SELECT component_preferences FROM users WHERE id='owner'`)
      .toMatchObject([{component_preferences: {}}]);
    const {createWebSession} = await import('../src/lib/web-session');
    owner = await createWebSession('owner');
    secondTab = await createWebSession('owner');
    stranger = await createWebSession('other');
    await device('desktop', token);
    await device('tablet', otherDevice);
    await device('foreign', foreign, 'other');
    lifecycle = await import('../src/app/api/v1/plugin/lifecycle/route');
    approvals = await import('../src/app/api/v1/approvals/route');
    context = await import('../src/app/api/v1/approvals/[id]/context/route');
    plugin = await import('../src/app/api/v1/plugin/approvals/route');
  }, 30000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.end();
    if (!created || !base) return;
    const admin = postgres(base, {max: 1});
    try { await admin.unsafe(`DROP DATABASE "${database}" WITH (FORCE)`); }
    finally { await admin.end(); }
  });

  const submit = (body: object, auth: Auth = owner) => approvals.POST(request('approvals', auth, body));
  const inbox = (auth: Auth = owner) => approvals.GET(request('approvals', auth));
  const policy = async (auth: Auth = owner) => (await success<{auto_approval:AutoPolicy}>(inbox(auth))).auto_approval;
  const change = (version:number,enabled:boolean,threshold=.5,auth:Auth=owner) =>
    submit({action:'set_auto_approval',version,enabled,threshold},auth);
  async function toggle(enabled:boolean,threshold=.5) {
    const next=change((await policy()).version,enabled,threshold);
    return (await success<{auto_approval:AutoPolicy}>(next)).auto_approval;
  }
  const latest = (id: string, auth?: Auth) =>
    context.GET(request('approvals/' + id + '/context', auth), {params: {id}});
  async function timeline(p: Binding, auth: Auth = owner, query = '') {
    const {GET} = await import('../src/app/api/v1/sessions/[id]/stats/route');
    const res = await GET(request('sessions/' + p.session_id + '/stats' + query, auth), {params: {id: p.session_id}});
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    return success(Promise.resolve(res));
  }
  const span = (item: ApprovalItem, i = 0) => ({
    start_ms: Date.parse(item.history[i].at), end_ms: Date.parse(item.history[i + 1].at),
  });
  const agent = (body: object, auth: Auth = token) => plugin.POST(request('plugin/approvals', auth, body));
  const item = async (res: Promise<Response>) => (await success<{item: ApprovalItem}>(res)).item;
  const items = async (auth?: Auth) => (await success<{items: ApprovalItem[]}>(inbox(auth))).items;
  const poll = (p: Prompt, revision = 1, auth: Auth = token) => agent({...p, action: 'poll', revision}, auth);
  const body = (p: Prompt, patch: Partial<Question> = {}) => ({
    ...p, action: 'create', capabilities: caps, expires_at: new Date(Date.now() + 3600000).toISOString(),
    question: {...question, ...patch},
  });
  const open = async (binding: Binding, patch: Partial<Question> = {}, auth = token) => {
    const p = {...binding, id: randomUUID()};
    expect(await item(agent(body(p, patch), auth))).toMatchObject({...p, state: 'open', revision: 1});
    return p;
  };
  async function bind(auth = token): Promise<Binding> {
    const key = {native_id: randomUUID(), run_id: randomUUID()};
    const init = request('plugin/lifecycle', auth, {...key, action: 'start', title: 'Evaluate search fallback'});
    const {session_id, task_id} = await success<Binding>(lifecycle.POST(init));
    return {...key, session_id, task_id};
  }

  async function setApproval(enabled: boolean, browser = owner) {
    const components = await import('../src/app/api/v1/components/route');
    const {url, headers} = request('components', browser);
    const patch = new NextRequest(url, {method: 'PATCH', headers, body: JSON.stringify({id: 'contextapproval', enabled})});
    return success(components.PATCH(patch));
  }

  it('discovers only the authenticated device and owner capabilities without creating a question', async () => {
    const { GET } = await import('../src/app/api/v1/plugin/capabilities/route');
    const read = (auth?: Auth) => GET(request('plugin/capabilities', auth));
    const before = await db`SELECT count(*) FROM approval_questions`;
    for (const auth of [undefined, owner, credential()]) {
      const denied = await read(auth);
      expect(denied.status).toBe(401);
      expect(denied.headers.get('cache-control')).toContain('no-store');
    }
    const result = await read(token);
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(await result.json()).toEqual({
      instance_id: 'desktop', device_id: 'desktop',
      approval: { id: 'contextapproval', contract: 'decision.wait.v1', enabled: true },
      release: expect.objectContaining({ protocol: 1, version: expect.any(String) }),
    });
    const flags = async (auth: Auth) => (await success<{approval: {enabled: boolean}}>(read(auth))).approval.enabled;
    await setApproval(false);
    try {
      expect(await flags(token)).toBe(false);
      expect(await flags(otherDevice)).toBe(false);
      expect(await flags(foreign)).toBe(true);
    } finally { await setApproval(true); }
    vi.stubEnv('PCP_APPROVAL_ENABLED','false');
    try { expect(await flags(token)).toBe(false); }
    finally { vi.stubEnv('PCP_APPROVAL_ENABLED','true'); }
    const limited = credential();
    await device('limited', limited);
    await db`UPDATE plugin_instances SET desired_config = desired_config || '{"sync_enabled":false}'::jsonb WHERE id='limited'`;
    expect(await flags(limited)).toBe(false);
    await db`UPDATE plugin_instances SET desired_config = desired_config || '{"sync_enabled":true}'::jsonb, client_type='manual' WHERE id='limited'`;
    expect(await flags(limited)).toBe(false);
    await db`UPDATE plugin_instances SET revoked = true WHERE id='limited'`;
    expect((await read(limited)).status).toBe(401);
    expect(await db`SELECT count(*) FROM approval_questions`).toEqual(before);
  });

  it('pins a JSON revision on this task only and rolls back an invalid demo', async () => {
    const binding = await bind(), other = await bind();
    const demo = {asset_id: randomUUID(), version: 1, sha256: 'a'.repeat(64)};
    await db`INSERT INTO task_assets(id,owner_user_id,task_id,name,sha256,size_bytes,written_bytes)
      VALUES (${demo.asset_id},'owner',${binding.task_id},'example.json',${demo.sha256},8,8)`;
    await db`UPDATE task_assets SET version=2,sha256=${'b'.repeat(64)} WHERE id=${demo.asset_id}`;
    const options = [{...question.options[0], demo},question.options[1]];
    const p = await open(binding, {options});
    expect((await item(poll(p))).question.options).toEqual(options);
    for (const [scope, reference] of [[other,demo],[binding,{...demo, version:2}],[binding,{...demo, asset_id:randomUUID()}]] as const) {
      const prompt = {...scope,id:randomUUID()};
      const res = await agent(body(prompt,{options:[{...options[0],demo:reference}, options[1]]}));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({code:'DEMO_UNAVAILABLE'});
      expect(await db`SELECT id FROM approval_questions WHERE id=${prompt.id}`).toHaveLength(0);
    }
    await item(agent({...p,action:'cancel',revision:1}));
  });

  it('binds HTML demos to the original task and question, including closed history', async () => {
    const binding = await bind();
    const demo = {asset_id:randomUUID(),version:1,sha256:'c'.repeat(64)};
    await db`INSERT INTO task_assets(id,owner_user_id,task_id,name,sha256,size_bytes,written_bytes)
      VALUES (${demo.asset_id},'owner',${binding.task_id},'screen.html',${demo.sha256},32,32)`;
    const options = [{...question.options[0],demo},question.options[1]];
    const p = await open(binding,{options});
    const {visibleDemo} = await import('../src/extensions/approval/server');
    const {db:app} = await import('../src/lib/db');
    const review = (opts: {owner?:string;task?:string;id?:string;pin?:typeof demo} = {}) =>
      app.transaction(tx => visibleDemo(tx,{kind:'user',userId:opts.owner ?? 'owner',displayName:'Test',isAdmin:true},
        opts.id ?? p.id,opts.task ?? p.task_id,opts.pin ?? demo));
    expect(await review()).toBe(true);
    expect(await review({owner:'other'})).toBe(false);
    expect(await review({id:randomUUID()})).toBe(false);
    expect(await review({task:'other'})).toBe(false);
    expect(await review({pin:{...demo,version:2}})).toBe(false);
    await item(agent({...p,action:'cancel',revision:1}));
    expect(await review()).toBe(true);
    const moved = randomUUID();
    await db`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES (${moved},${moved},'Other project','owner')`;
    await db`UPDATE sessions SET project_id=${moved} WHERE id=${p.session_id}`;
    expect(await review()).toBe(false);
    await db`UPDATE sessions SET project_id=NULL,archived=true WHERE id=${p.session_id}`;
    expect(await review()).toBe(false);
  });

  it('requires the right auth surface, CSRF and ordinary account ownership at every action', async () => {
    const p = await open(await bind());
    expect((await approvals.GET(request('approvals'))).status).toBe(401);
    expect((await inbox(token)).status).toBe(401);
    expect((await submit(answer(p), token)).status).toBe(401);
    expect((await submit(answer(p), {...owner, csrfValue: 'wrong'})).status).toBe(403);
    expect((await poll(p, 1, owner)).status).toBe(401);
    expect((await poll(p, 1, credential())).status).toBe(401);
    expect(await items(stranger)).toHaveLength(0);
    expect([403, 404]).toContain((await submit(answer(p), stranger)).status);
    const owned = await items();
    expect(owned.find(q => q.id === p.id)).toMatchObject({state: 'open', decision: null, device_id: 'desktop', agent: 'codex'});
    expect(JSON.stringify(owned)).not.toContain(token);
    expect(JSON.stringify(owned)).not.toContain(owner.sessionValue);
    expect((await inbox()).headers.get('cache-control')).toContain('no-store');
    expect((await poll(p)).headers.get('cache-control')).toContain('no-store');
    await db`UPDATE users SET is_admin = true WHERE id = 'other'`;
    try {
      expect(await items(stranger)).toHaveLength(0);
      expect((await submit(answer(p), stranger)).status).toBe(404);
    } finally { await db`UPDATE users SET is_admin = false WHERE id = 'other'`; }
    expect((await submit(answer(p, 'missing'))).status).toBe(400);
    expect((await item(poll(p))).decision).toBeNull();
  });

  it('pages a single task by decision time with owner, component and current session checks', async () => {
    const {GET} = await import('../src/app/api/v1/tasks/[id]/approvals/route');
    const key = await bind();
    const history = (page = 1, auth: Auth = owner) => GET(request(
      'tasks/' + key.task_id + '/approvals?page=' + page, auth), { params: {id: key.task_id} });
    type Page = {items: {id: string; answer: string | null}[]; page: number; has_more: boolean};
    expect((await history(0)).status).toBe(400);
    expect((await history(1, token)).status).toBe(401);
    expect((await history(1, stranger)).status).toBe(404);
    expect(await success(history())).toEqual({items: [], page: 1, has_more: false});
    const first = await open(key), last = await open(key);
    for (let i = 0; i < 4; i++) await open(key);
    // A later delivery must not move an older decision ahead of a newer one.
    const decision = await item(submit(answer(first)));
    await item(submit(answer(last, 'index')));
    await item(agent({...first, revision: 1, action: 'consume', decision_id: decision.decision!.id}));
    const result = await history();
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    const one = await success<Page>(Promise.resolve(result));
    const two = await success<Page>(history(2));
    expect(one.has_more).toBe(true);
    expect(one.items).toHaveLength(5);
    expect(one.items[0]).toMatchObject({id: last.id, answer: 'Full text'});
    expect(one.items[1]).toMatchObject({id: first.id, answer: 'Limit SQL rows'});
    expect(JSON.stringify(one)).not.toContain(question.context);
    expect(JSON.stringify(one)).not.toContain(key.native_id);
    expect(two.has_more).toBe(false);
    expect(two.items).toHaveLength(1);
    expect(new Set([...one.items, ...two.items].map(row => row.id)).size).toBe(6);
    await db`UPDATE users SET is_admin=true WHERE id='other'`;
    try { expect((await history(1, stranger)).status).toBe(404); }
    finally { await db`UPDATE users SET is_admin=false WHERE id='other'`; }
    await db`UPDATE sessions SET archived=true WHERE id=${key.session_id}`;
    expect(await success(history())).toEqual({items: [], page: 1, has_more: false});
    vi.stubEnv('PCP_APPROVAL_ENABLED', 'false');
    try { expect((await history()).status).toBe(503); }
    finally { vi.stubEnv('PCP_APPROVAL_ENABLED', 'true'); }
  });

  it('returns just the last recorded ordinal for the bound session on each open, even after a decision', async () => {
    const p = await open(await bind()), other = await open(await bind());
    const header = {id: p.id, title: question.title, session_id: p.session_id};
    expect(await success(latest(p.id, owner))).toEqual({...header, message: null});
    async function append(binding: Prompt, count: number, content: string) {
      await db.begin(async tx => {
        await tx`SELECT set_config('pcp.writer_run', ${binding.run_id}, true),
          set_config('pcp.writer_owner', 'plugin:desktop', true)`;
        await tx`INSERT INTO messages (id, session_id, ordinal, role, content, observed_at, source_json, metadata_json)
          VALUES (${randomUUID()}, ${binding.session_id}, ${count}, 'assistant', ${content},
            '2026-01-15T00:00:00Z'::timestamptz - ${count}::integer * interval '1 second',
            '{"private":"source"}', '{"private":"metadata"}')`;
      });
    }
    await append(p, 1, 'First message');
    await append(other, 500, 'Other session');
    expect(await success(latest(p.id, secondTab))).toEqual({...header, message: {
      ordinal: 1, role: 'assistant', content: 'First message', observed_at: '2026-01-14T23:59:59.000Z',
    }});
    await item(submit(answer(p)));
    await append(p, 2, 'Most recent recorded message');
    const res = await latest(p.id, owner);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({...header, message: {
      ordinal: 2, role: 'assistant', content: 'Most recent recorded message', observed_at: '2026-01-14T23:59:58.000Z',
    }});
    expect(JSON.stringify(await items())).not.toContain('Most recent recorded message');
    expect(JSON.stringify(await item(poll(p)))).not.toContain('Most recent recorded message');
    await db`UPDATE sessions SET task_id = ${other.task_id} WHERE id = ${p.session_id}`;
    expect((await latest(p.id, owner)).status).toBe(404);
  });

  it('hides context from non-owners, agent credentials, invalid IDs and signed-out browsers', async () => {
    const p = await open(await bind());
    for (const auth of [undefined, token, credential(), {...owner, sessionValue: 'expired'}]) {
      const denied = await latest(p.id, auth);
      expect(denied.status).toBe(401);
      expect(denied.headers.get('cache-control')).toBe('private, no-store');
    }
    const missing = await latest(randomUUID(), owner);
    expect(missing.status).toBe(404);
    const hidden = await missing.json();
    expect(await (await latest('invalid', owner)).json()).toEqual(hidden);
    expect(await (await latest(p.id, stranger)).json()).toEqual(hidden);
    await db`UPDATE users SET is_admin = true WHERE id = 'other'`;
    try { expect(await (await latest(p.id, stranger)).json()).toEqual(hidden); }
    finally { await db`UPDATE users SET is_admin = false WHERE id = 'other'`; }
    await db`UPDATE sessions SET archived = true WHERE id = ${p.session_id}`;
    expect(await (await latest(p.id, owner)).json()).toEqual(hidden);
  });

  it('rechecks a browser session that changed while the decision body was arriving', async () => {
    const {createWebSession, sha256Hex} = await import('../src/lib/web-session');
    const p = await open(await bind());
    for (const change of ['logout', 'expired', 'reassigned', 'csrf']) {
      const browser = await createWebSession('owner');
      const hash = sha256Hex(browser.sessionValue);
      // A zero high-water mark delays the change until the handler requests the body.
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (change === 'logout') await db`DELETE FROM web_sessions WHERE id_hash = ${hash}`;
          if (change === 'expired') await db`UPDATE web_sessions SET expires_at = now() WHERE id_hash = ${hash}`;
          if (change === 'reassigned') await db`UPDATE web_sessions SET user_id = 'other' WHERE id_hash = ${hash}`;
          if (change === 'csrf') await db`UPDATE web_sessions SET csrf_hash = ${sha256Hex('rotated')} WHERE id_hash = ${hash}`;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(answer(p))));
          controller.close();
        },
      }, {highWaterMark: 0});
      const {url, headers} = request('approvals', browser);
      const init = {method: 'POST', headers, body: stream, duplex: 'half'};
      const res = await approvals.POST(new NextRequest(url, init));
      expect(res.status, change).toBe(change === 'csrf' ? 403 : 401);
    }
    expect(await item(poll(p))).toMatchObject({state: 'open', decision: null});
  });

  it('rechecks group membership on existing cookies for open questions, history and previously reviewed choices', async () => {
    const key = await bind(), active = await open(key), closed = await open(key);
    await item(submit({...ref(closed), action: 'local'}));
    vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', 'reviewers');
    try {
      await db`UPDATE users SET groups_json = '["reviewers"]' WHERE id = 'owner'`;
      expect((await items()).filter(row => row.session_id === key.session_id)).toHaveLength(2);
      expect((await latest(closed.id, owner)).status).toBe(200);
      const preview = await success<Preview>(submit({action: 'preview', items: [ref(active)]}));
      expect(preview.eligible).toHaveLength(1);
      await db`UPDATE users SET groups_json = '[]' WHERE id = 'owner'`;
      expect(await items()).toEqual([]);
      expect((await latest(active.id, owner)).status).toBe(404);
      expect((await latest(closed.id, owner)).status).toBe(404);
      expect((await poll(active)).status).toBe(401);
      expect((await submit(answer(active))).status).toBe(404);
      expect(await success(submit({action: 'confirm', preview_id: preview.preview_id, items: preview.eligible})))
        .toMatchObject({accepted: [], skipped: [{id: active.id}]});
      await db`UPDATE users SET is_admin = true WHERE id = 'owner'`;
      expect((await items()).find(row => row.id === active.id)).toMatchObject({state: 'open', decision: null});
    } finally {
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', '');
      await db`UPDATE users SET is_admin = false, groups_json = '[]' WHERE id = 'owner'`;
    }
  });

  it('cannot publish a malformed question or attach it to a different thread, run, device or task', async () => {
    const key = await bind(), another = await bind();
    const p = {...key, id: randomUUID()};
    const create = body(p, {title: 'Can we use the index for \u{20000}?'});
    const options = [question.options[0], question.options[0]];
    const invalid = [
      {...create, topic_id: 'ignored'},
      {...create, question: {...question, recommended_id: 'missing'}},
      {...create, question: {...question, options}},
      {...create, question: {...question, context: 'Unusable\0text'}},
      {...create, question: {...question, context: 'Unpaired\ud800'}},
      {...create, expires_at: '2030-04-01T03:00:00+25:90'},
      {...create, expires_at: new Date(Date.now() - 60000).toISOString()},
      {...create, expires_at: new Date(Date.now() + 25 * 3600000).toISOString()},
    ];
    for (const [index, payload] of invalid.entries()) {
      expect((await agent(payload)).status, `Invalid fixture accepted: approvals / validation case ${index}`).toBe(400);
    }
    for (const patch of [{native_id: another.native_id}, {run_id: another.run_id},
      {session_id: another.session_id}, {task_id: another.task_id}]) {
      expect([403, 404, 409]).toContain((await agent({...create, ...patch})).status);
    }
    for (const auth of [otherDevice, foreign]) expect([403, 404, 409]).toContain((await agent(create, auth)).status);
    expect((await items()).some(q => q.id === p.id)).toBe(false);
    const before = await db`SELECT count(*)::int AS total FROM sessions`;
    const created = await item(agent(create));
    expect(created).toMatchObject({...p, revision: 1, state: 'open', decision: null});
    expect(created.question.title).toBe(create.question.title);
    expect((await submit({...answer(p), reason: 'Unusable\0reason'})).status).toBe(400);
    expect((await submit({...ref(p), action: 'clarify', text: 'Unusable\0clarification'})).status).toBe(400);
    for (const auth of [otherDevice, foreign]) expect([403, 404, 409]).toContain((await poll(p, 1, auth)).status);
    expect([403, 404, 409]).toContain((await poll({...another, id: p.id})).status);
    expect(await db`SELECT count(*)::int AS total FROM sessions`).toEqual(before);
  });

  it('rejects credential-shaped data before it reaches a question, response, or history log', async () => {
    const p = {...await bind(), id: randomUUID()};
    const secret = credential(), header = 'Bearer ' + randomBytes(20).toString('hex');
    for (const create of [body(p, {context: secret}), body(p, {evidence: [header]})]) {
      const response = await agent(create);
      expect(response.status).toBe(400);
      const error = await response.text();
      expect(error).not.toContain(secret);
      expect(error).not.toContain(header);
    }
    expect(await db`SELECT id FROM approval_questions WHERE id = ${p.id}`).toHaveLength(0);
    await item(agent(body(p)));
    expect((await submit({...answer(p), reason: header})).status).toBe(400);
    expect((await submit({...ref(p), action: 'clarify', text: secret})).status).toBe(400);
    const pending = await item(submit({...ref(p), action: 'clarify', text: 'What is the query budget?'}));
    expect((await agent({...p, revision: 1, action: 'revise', question, response: secret})).status).toBe(400);
    expect(await item(poll(p))).toEqual(pending);
  });

  it('rejects invalid model estimates before persisting a create or revision', async () => {
    const p = {...await bind(), id: randomUUID()};
    const create = body(p);
    const invalid = [[undefined, 1], [null, 1], [0, 0], [0.75, 0.1], [-0.2, 1.2], ['0.5', 0.5]];
    const bad = invalid.map(pair => ({...question, options: question.options.map((o,i) => ({...o, confidence: pair[i]}))}));
    for (const q of bad) expect((await agent({...create, question: q})).status).toBe(400);
    expect((await items()).some(row => row.id === p.id)).toBe(false);
    await item(agent(create));
    const pending = await item(submit({...ref(p), action: 'clarify', text: 'Clarify the recommendation'}));
    for (const q of bad) {
      expect((await agent({...p, action: 'revise', revision: 1, response: 'New estimates', question: q})).status).toBe(400);
    }
    expect(await item(poll(p))).toEqual(pending);
  });

  it('deduplicates concurrent creates, rejects changed retries and ranks incomplete estimates last', async () => {
    const key = await bind(), p = {...key, id: randomUUID()};
    const create = body(p);
    const responses = await Promise.all([item(agent(create)), item(agent(create))]);
    expect(responses[0]).toEqual(responses[1]);
    expect((await agent({...create, question: {...question, title: 'Different question'}})).status).toBe(409);
    const unknown = await open(key);
    // Simulate a pre-enforcement row without allowing a new unscored write.
    await db`UPDATE approval_questions SET question = question #- '{options,0,confidence}' WHERE id = ${unknown.id}`;
    const split = await open(key, {options: question.options.map(o => ({...o, confidence: 0.5}))});
    const rows = (await items()).filter(q => q.session_id === key.session_id);
    expect(rows.map(q => q.id)).toEqual([split.id, p.id, unknown.id]);
    expect(rows[0].uncertainty).toBe(1);
    expect(rows[1].uncertainty).toBeCloseTo(0.992774, 5);
    expect(rows[2].uncertainty).toBeNull();
    expect(rows.every(q => q.decision === null)).toBe(true);
  });

  it('round-trips clarification, requires a fresh revision and keeps original evidence for review', async () => {
    const p = await open(await bind());
    const text = 'Which limit is safe?', response = 'Limit the fallback to 100 rows.';
    const pending = await item(submit({...ref(p), action: 'clarify', text}));
    expect(pending).toMatchObject({state: 'clarification', clarification: text, decision: null});
    expect(await item(poll(p))).toMatchObject({state: 'clarification', clarification: text, decision: null});
    expect((await submit(answer(p))).status).toBe(409);
    const revised = {...question, how: response, recommended_id: 'index'};
    const update = {...p, revision: 1, action: 'revise', question: revised, response};
    const next = await item(agent(update));
    expect(next).toMatchObject({state: 'open', revision: 2, question: revised, decision: null});
    expect(await item(agent(update))).toEqual(next);
    expect(next.history).toEqual(expect.arrayContaining([
      expect.objectContaining({revision: 1, question: expect.objectContaining({how: question.how})}),
      expect.objectContaining({text}), expect.objectContaining({text: response}),
    ]));
    expect((await submit(answer(p))).status).toBe(409);
    expect((await agent({...update, response: 'Stale correction'})).status).toBe(409);
    expect((await poll(p)).status).toBe(409);
    expect(await item(submit(answer(p, 'index', 2)))).toMatchObject({revision: 2, decision: {choice_id: 'index'}});
  });

  htmlCases({db:() => db,bind,body,agent,item,submit,poll,foreign});
  revisionCases({
    bind, open, body, agent, submit, item, items, poll, foreign,
    disconnect: async p => { await db`UPDATE session_writer_locks SET expires_at=clock_timestamp() WHERE session_id=${p.session_id}`; },
    end: ({native_id,run_id}) => lifecycle.POST(request('plugin/lifecycle',token,{native_id,run_id,action:'end'})),
    attach: async (writer, task) => { await db`UPDATE sessions SET task_id=${task} WHERE id=${writer.session_id}`; },
    archive: async p => { await db`UPDATE sessions SET archived=true WHERE id=${p.session_id}`; },
  });

  it('projects only closed board intervals per revision without acknowledgment or clarification latency', async () => {
    const p = await open(await bind());
    const empty = {events: [], next: null};
    expect(await timeline(p)).toEqual(empty);
    const first = await item(submit({...ref(p), action: 'clarify', text: 'What is the budget?'}));
    const one = {...empty, decision_waits: [span(first)]};
    expect(await timeline(p)).toEqual(one);
    await item(agent({...p, action: 'revise', revision: 1, question, response: 'Use index limits.'}));
    expect(await timeline(p)).toEqual(one);
    const second = await item(submit(answer(p, 'index', 2)));
    const expected = {...empty, decision_waits: [span(first), span(second, 2)]};
    expect(await timeline(p)).toEqual(expected);
    const requestId = {...p, revision: 2, decision_id: second.decision!.id};
    await item(agent({...requestId, action: 'consume'}));
    await item(agent({...requestId, action: 'ack'}));
    expect(await timeline(p)).toEqual(expected);
    expect(await timeline(p, owner, '?after=' + 'a'.repeat(64))).toEqual(empty);
    await success(lifecycle.POST(request('plugin/lifecycle', token,
      {native_id: p.native_id, run_id: p.run_id, action: 'end'})));
    expect(await timeline(p)).toEqual(expected);
  });

  it('closes at bulk answer, handoff, cancel or expiry and ignores local-only creation', async () => {
    const binding = await bind();
    await item(agent({...body({...binding, id: randomUUID()}), capabilities: []}));
    expect(await timeline(binding)).toEqual({events: [], next: null});
    const p = await open(binding);
    const preview = await success<Preview>(submit({action: 'preview', items: [ref(p)]}));
    await success(submit({action: 'confirm', preview_id: preview.preview_id, items: preview.eligible}));
    const bulk = await item(poll(p));
    const local = await item(submit({...ref(await open(binding)), action: 'local'}));
    const cancelled = await item(agent({...await open(binding), action: 'cancel', revision: 1}));
    const expires = await open(binding);
    // Use a past synthetic deadline rather than sleeping in the test.
    await db`UPDATE approval_questions SET
      history=jsonb_set(history,'{0,at}','"2001-01-01T00:00:00.000Z"'::jsonb),
      expires_at='2001-01-01T00:01:00.000Z' WHERE id=${expires.id}`;
    expect(await timeline(binding)).toEqual({
      events: [], next: null,
      decision_waits: [
        {start_ms: Date.UTC(2001, 0, 1), end_ms: Date.UTC(2001, 0, 1, 0, 1)},
        span(bulk), span(local), span(cancelled),
      ],
    });
  });

  it('keeps decision waits private to the current signed-in owner, bindings and component preferences', async () => {
    const {decisionWaitsBySession} = await import('../src/lib/approval/decision-waits');
    const {sha256Hex} = await import('../src/lib/web-session');
    const p = await open(await bind()), other = await open(await bind());
    const closed = span(await item(submit(answer(p))));
    const closedOther = span(await item(submit(answer(other))));
    const identity = {kind: 'user' as const, userId: 'owner', displayName: 'Owner', isAdmin: false};
    const cookie = sha256Hex(owner.sessionValue);
    const ids = [p.session_id, other.session_id, p.session_id, 'missing'];
    expect(await decisionWaitsBySession(identity, cookie, ids)).toEqual(
      new Map([[p.session_id, [closed]], [other.session_id, [closedOther]]]));
    expect(await decisionWaitsBySession(identity, sha256Hex(stranger.sessionValue), ids)).toEqual(new Map());
    expect(await decisionWaitsBySession(identity, cookie, [...ids, ...Array.from({length: 201}, (_, i) => String(i))]))
      .toEqual(new Map());
    const empty = {events: [], next: null};
    const allowed = {...empty, decision_waits: [closed]};
    expect(await timeline(p)).toEqual(allowed);
    await db`UPDATE sessions SET principal='test:waits' WHERE id=${p.session_id}`;
    await db`INSERT INTO identities(principal, user_id, link_method) VALUES ('test:waits','other','admin')`;
    try {
      expect(await timeline(p, stranger)).toEqual(empty);
      await db`UPDATE users SET is_admin=true WHERE id='other'`;
      expect(await timeline(p, stranger)).toEqual(empty);
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', 'withdrawn');
      const stats = await import('../src/app/api/v1/sessions/[id]/stats/route');
      const denied = await stats.GET(request('sessions/'+p.session_id+'/stats', owner), {params:{id:p.session_id}});
      expect(denied.status).toBe(403);
      expect(await denied.json()).not.toHaveProperty('events');
      expect(await decisionWaitsBySession(identity, cookie, ids)).toEqual(new Map());
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', '');
      vi.stubEnv('PCP_APPROVAL_ENABLED', 'false');
      expect(await timeline(p)).toEqual(empty);
      vi.stubEnv('PCP_APPROVAL_ENABLED', 'true');
      await db`UPDATE users SET component_preferences='{"contextapproval":false}' WHERE id='owner'`;
      expect(await timeline(p)).toEqual(empty);
      await db`UPDATE users SET component_preferences='{"contextstats":false}' WHERE id='owner'`;
      expect(await timeline(p)).toEqual({...empty, disabled: true});
      expect(await decisionWaitsBySession(identity, cookie, ids)).toEqual(new Map());
    } finally {
      vi.stubEnv('PCP_OIDC_REQUIRED_GROUP', '');
      vi.stubEnv('PCP_APPROVAL_ENABLED', 'true');
      await db`DELETE FROM identities WHERE principal='test:waits'`;
      await db`UPDATE users SET is_admin=false WHERE id='other'`;
      await db`UPDATE users SET component_preferences='{}' WHERE id='owner'`;
    }
    expect(await timeline(p)).toEqual(allowed);
    await db`UPDATE sessions SET task_id=${other.task_id} WHERE id=${p.session_id}`;
    expect(await timeline(p)).toEqual(empty);
    await db`UPDATE sessions SET archived=true WHERE id=${other.session_id}`;
    expect(await timeline(other)).toEqual(empty);
  });

  it('elects one reviewer, delivers only to the original run and acknowledges idempotently', async () => {
    const p = await open(await bind());
    const results = await Promise.all([submit(answer(p)), submit(answer(p, 'index'), secondTab)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = results[0].ok ? 'bounded' : 'index';
    const answered = await item(poll(p));
    expect(answered).toMatchObject({state: 'answered', decision: {choice_id: winner, reason: answer(p).reason}});
    const consume = {...p, revision: 1, action: 'consume', decision_id: answered.decision!.id};
    const ack = {...consume, action: 'ack'};
    expect((await agent(ack)).status).toBe(409);
    expect((await agent({...consume, decision_id: randomUUID()})).status).toBe(409);
    expect([403, 404, 409]).toContain((await agent(consume, otherDevice)).status);
    expect([403, 404, 409]).toContain((await agent({...consume, run_id: randomUUID()})).status);
    const claim = await item(agent(consume));
    expect(claim).toMatchObject({state: 'claimed', decision: answered.decision});
    expect(await item(agent(consume))).toEqual(claim);
    expect((await agent({...ack, decision_id: randomUUID()})).status).toBe(409);
    const receipt = await item(agent(ack));
    expect(receipt).toMatchObject({state: 'consumed', decision: answered.decision});
    expect(await item(agent(ack))).toEqual(receipt);
    expect((await agent(consume)).status).toBe(409);
    expect((await submit(answer(p))).status).toBe(409);
    expect((await items()).find(q => q.id === p.id)).toEqual(receipt);
    expect(await db`SELECT id FROM messages WHERE session_id = ${p.session_id}`).toHaveLength(0);
  });

  it('allows a local handoff or remote choice to win just once, including agents without wait support', async () => {
    const key = await bind(), p = await open(key);
    const [local, remote] = await Promise.all([submit({...ref(p), action: 'local'}), submit(answer(p), secondTab)]);
    expect([local.status, remote.status].sort()).toEqual([200, 409]);
    const final = await item(poll(p));
    expect(final.state).toBe(local.ok ? 'local' : 'answered');
    expect(final.decision?.choice_id ?? null).toBe(local.ok ? null : 'bounded');
    const unsupported = {...key, id: randomUUID()};
    expect(await item(agent({...body(unsupported), capabilities: []}))).toMatchObject({state: 'local', decision: null});
    expect((await submit(answer(unsupported))).status).toBe(409);
    const basic = {...key, id: randomUUID()};
    expect(await item(agent({...body(basic), capabilities: ['decision.wait.v1']}))).toMatchObject({can_clarify: false});
    expect((await submit({...ref(basic), action: 'clarify', text: 'Can you explain?'})).status).toBe(409);
  });

  it('previews only reviewed defaults and reports races per item, excluding late arrivals and restricted choices', async () => {
    const key = await bind();
    const normal = await open(key), changed = await open(key), expired = await open(key);
    const restricted = await open(key, {impact: 'destructive'}), security = await open(key, {impact: 'security'});
    const none = await open(key, {recommended_id: null}), pending = await open(key), answered = await open(key);
    await item(submit({...ref(pending), action: 'clarify', text: 'What about retention?'}));
    await item(submit(answer(answered, 'index')));
    const selected = [normal, changed, expired, restricted, security, none, pending, answered];
    const selection = selected.map(p => ref(p));
    const preview = await success<Preview>(submit({action: 'preview', items: selection}));
    expect(preview.eligible).toHaveLength(3);
    expect(preview.eligible).toEqual(expect.arrayContaining(
      [normal, changed, expired].map(p => ({...ref(p), choice_id: 'bounded'}))
    ));
    expect(preview.skipped.map(s => s.id).sort()).toEqual([restricted, security, none, pending, answered].map(p => p.id).sort());
    expect((await item(poll(normal))).decision).toBeNull();

    const late = await open(key);
    const confirm = {action: 'confirm', preview_id: preview.preview_id, items: preview.eligible};
    expect((await submit({...confirm, items: [...confirm.items, {...ref(late), choice_id: 'bounded'}]})).status).toBe(409);
    expect((await submit({...confirm, items: confirm.items.map(row => ({...row, choice_id: 'index'}))})).status).toBe(409);
    expect([403, 404, 409]).toContain((await submit(confirm, stranger)).status);
    expect((await item(poll(normal))).decision).toBeNull();

    await item(submit({...ref(changed), action: 'clarify', text: 'Please check the latest migration.'}, secondTab));
    await item(agent({...changed, revision: 1, action: 'revise', question, response: 'Checked the new migration.'}));
    await db`UPDATE approval_questions SET expires_at = now() - interval '1 minute' WHERE id = ${expired.id}`;
    const result = await success<{accepted: string[]; skipped: Preview['skipped']}>(submit(confirm));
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
    const a = await open(await bind()), b = await open(await bind());
    const review = {action: 'preview', items: [ref(a), ref(b)]};
    expect((await submit({action: 'preview', items: [ref(a), ref(a)]})).status).toBe(400);
    const preview = await success<Preview>(submit(review));
    await db`UPDATE approval_previews SET expires_at = now() - interval '1 minute' WHERE id = ${preview.preview_id}`;
    expect((await submit({action: 'confirm', preview_id: preview.preview_id, items: preview.eligible})).status).toBe(409);
    const next = await success<Preview>(submit(review));
    await db`UPDATE sessions SET archived = true WHERE id = ${b.session_id}`;
    const confirmed = await success<{accepted: string[]; skipped: Preview['skipped']}>(
      submit({action: 'confirm', preview_id: next.preview_id, items: next.eligible})
    );
    expect(confirmed.accepted).toEqual([a.id]);
    expect(confirmed.skipped.map(row => row.id)).toEqual([b.id]);
    expect(await db`SELECT decision FROM approval_questions WHERE id = ${b.id}`).toMatchObject([{decision: null}]);
  });

  it('fences an answered question when the session moves away and back, even with the old lease', async () => {
    const p = await open(await bind()), destination = await bind();
    const decision = (await item(submit(answer(p)))).decision!;
    await db`UPDATE sessions SET task_id = ${destination.task_id} WHERE id = ${p.session_id}`;
    await db`UPDATE sessions SET task_id = ${p.task_id} WHERE id = ${p.session_id}`;
    const result = await agent({...p, action: 'consume', revision: 1, decision_id: decision.id});
    expect([403, 404, 409]).toContain(result.status);
    expect(await db`SELECT state FROM approval_questions WHERE id = ${p.id}`).toMatchObject([{state: 'cancelled'}]);
  });

  it('retires a deleted question ID so stale single and bulk reviews cannot authorize a new wait', async () => {
    const original = await open(await bind());
    const preview = await success<Preview>(submit({action: 'preview', items: [ref(original)]}));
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
    const result = await success<{accepted: string[]; skipped: Preview['skipped']}>(
      submit({action: 'confirm', preview_id: preview.preview_id, items: preview.eligible}));
    expect(result.accepted).toEqual([]);
    expect(result.skipped.map(entry => entry.id)).toEqual([original.id]);
    expect(await item(poll(fresh))).toMatchObject({state: 'open', decision: null});
  });

  it('permits just one confirmation of a preview when two tabs race', async () => {
    const key = await bind();
    const a = await open(key), b = await open(key);
    const selected = [ref(a), ref(b)];
    const preview = await success<Preview>(submit({action: 'preview', items: selected}));
    const confirm = {action: 'confirm', preview_id: preview.preview_id, items: preview.eligible};
    const attempts = await Promise.all([submit(confirm), submit(confirm, secondTab)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
    for (const p of [a, b]) {
      const row = await item(poll(p));
      expect(row.decision?.choice_id).toBe(question.recommended_id);
      expect(row.history.filter(h => h.action === 'bulk_answer')).toHaveLength(1);
    }
  });

  it('does not let a new grant for the same session revive an earlier decision', async () => {
    const p = await open(await bind());
    const decision = (await item(submit(answer(p)))).decision!;
    await db`DELETE FROM connection_sessions WHERE instance_id = 'desktop' AND session_id = ${p.session_id}`;
    await db`INSERT INTO connection_sessions (instance_id, session_id, purpose, local_key)
      SELECT 'desktop', id, 'upload', external_key FROM sessions WHERE id = ${p.session_id}`;
    expect(await timeline(p)).not.toHaveProperty('decision_waits');
    const consume = {...p, revision: 1, action: 'consume', decision_id: decision.id};
    expect((await agent(consume)).status).toBe(403);
    expect((await items()).find(row => row.id === p.id)?.state).toBe('cancelled');
  });

  it('blocks old and replacement runs from inheriting an answer after the original lease expires', async () => {
    const p = await open(await bind());
    const q = await open(p);
    const decision = (await item(submit(answer(p)))).decision!;
    await db`UPDATE session_writer_locks SET expires_at = clock_timestamp() - interval '1 minute' WHERE session_id = ${p.session_id}`;
    expect((await items()).find(row => row.id === q.id)?.state).toBe('offline');
    expect((await poll(p)).status).toBe(409);
    expect((await submit(answer(q))).status).toBe(409);
    const successor = {native_id: p.native_id, run_id: randomUUID()};
    expect((await lifecycle.POST(request('plugin/lifecycle', token, {...successor, action: 'start'}))).status).toBe(200);
    for (const run_id of [p.run_id, successor.run_id]) {
      const result = await agent({...p, run_id, action: 'consume', revision: 1, decision_id: decision.id});
      expect([403, 404, 409]).toContain(result.status);
    }
  });

  it('rechecks revocation and the specific upload grant even after the owner has answered', async () => {
    for (const id of ['revoked', 'unlinked', 'paused']) {
      const secret = credential();
      await device(id, secret);
      const key = await bind(secret);
      const p = await open(key, {}, secret), q = await open(key, {}, secret);
      const decision = (await item(submit(answer(p)))).decision!;
      expect(await timeline(p)).toHaveProperty('decision_waits');
      if (id === 'revoked') await db`UPDATE plugin_instances SET revoked = true WHERE id = ${id}`;
      if (id === 'unlinked') await db`DELETE FROM connection_sessions WHERE instance_id = ${id} AND session_id = ${p.session_id}`;
      if (id === 'paused') await db`UPDATE plugin_instances SET desired_config = desired_config || '{"sync_enabled":false}' WHERE id = ${id}`;
      expect(await timeline(p)).not.toHaveProperty('decision_waits');
      const denied = await agent({...p, action: 'consume', revision: 1, decision_id: decision.id}, secret);
      expect(id === 'revoked' ? [401] : [403, 404, 409]).toContain(denied.status);
      expect([403, 404, 409]).toContain((await submit(answer(q))).status);
      expect(await db`SELECT decision FROM approval_questions WHERE id = ${q.id}`).toMatchObject([{decision: null}]);
      if (id === 'paused') {
        await db`UPDATE plugin_instances SET desired_config = desired_config || '{"sync_enabled":true}' WHERE id = ${id}`;
        expect((await item(poll(p, 1, secret))).state).toBe('cancelled');
        expect((await agent({...p, action: 'consume', revision: 1, decision_id: decision.id}, secret)).status).toBe(409);
        expect((await submit(answer(q))).status).toBe(409);
      }
    }
  });

  it('keeps requests cancelled when a task returns to its original owner', async () => {
    const p = await open(await bind());
    await db`UPDATE tasks SET owner_user_id = 'other' WHERE id = ${p.task_id}`;
    expect((await items()).some(row => row.id === p.id)).toBe(false);
    await db`UPDATE tasks SET owner_user_id = 'owner' WHERE id = ${p.task_id}`;
    const row = await item(poll(p));
    expect(row.state).toBe('cancelled');
    expect(row.history.filter(event => event.action === 'cancelled')).toHaveLength(1);
    expect((await submit(answer(p))).status).toBe(409);
  });

  it('returns unanswered waits to the original device on owner opt-out and never revives them', async () => {
    const binding = await bind(), pending = await open(binding), clarifying = await open(binding);
    const elsewhere = await open(await bind(foreign), {}, foreign);
    const candidate = {...binding, id: randomUUID()};
    const preview = await success<Preview>(submit({action: 'preview', items: [ref(pending)]}));
    expect(preview.eligible).toHaveLength(1);
    await item(submit({...ref(clarifying), action: 'clarify', text: 'Which limits apply?'}));
    await setApproval(false);
    try {
      expect(await success(inbox(secondTab))).toMatchObject({items: [], component: {enabled: false, fallback: 'local'}});
      expect((await latest(pending.id, owner)).status).toBe(503);
      const history = await import('../src/app/api/v1/tasks/[id]/approvals/route');
      expect((await history.GET(request('tasks/' + pending.task_id + '/approvals', owner),
        {params: {id: pending.task_id}})).status).toBe(503);
      expect((await submit(answer(pending), secondTab)).status).toBe(503);
      expect((await submit({action: 'preview', items: [ref(pending)]})).status).toBe(503);
      expect((await agent(body(candidate))).status).toBe(503);
      expect((await agent({...clarifying, revision: 1, action: 'revise', question, response: 'Use a fixed limit.'})).status).toBe(503);
      expect(await db`SELECT 1 FROM approval_questions WHERE id=${candidate.id}`).toHaveLength(0);
      expect((await item(poll(elsewhere, 1, foreign))).state).toBe('open');
      for (const p of [pending, clarifying]) {
        const returned = await item(poll(p));
        expect(returned).toMatchObject({state: 'local', decision: null});
        expect(returned.history.at(-1)).toMatchObject({action: 'local', actor: 'user:owner'});
      }
      await setApproval(false);
    } finally { await setApproval(true); }
    expect((await item(poll(pending))).history.filter(e => e.action === 'local')).toHaveLength(1);
    expect((await item(poll(clarifying))).state).toBe('local');
    expect((await submit(answer(pending))).status).toBe(409);
    expect((await submit({action: 'confirm', preview_id: preview.preview_id, items: preview.eligible})).status).toBe(409);
    expect(await item(agent(body(candidate)))).toMatchObject({state: 'open', decision: null});
  });

  it('keeps a submitted answer recoverable only by the exact bound waiter after opt-out', async () => {
    const binding = await bind(), claimed = await open(binding);
    const answered = {...binding, id: randomUUID()};
    const original = body(answered);
    await item(agent(original));
    const first = await item(submit(answer(claimed)));
    const second = await item(submit(answer(answered, 'index')));
    const claim = {...claimed, revision: 1, action: 'consume', decision_id: first.decision!.id};
    const collect = {...answered, revision: 1, action: 'consume', decision_id: second.decision!.id};
    await item(agent(claim));
    await setApproval(false);
    try {
      const ack = {...claim, action: 'ack'};
      expect([403, 404, 409]).toContain((await agent(ack, otherDevice)).status);
      expect((await agent({...ack, decision_id: randomUUID()})).status).toBe(409);
      const acknowledged = await item(agent(ack));
      expect(acknowledged).toMatchObject({state: 'consumed', decision: first.decision});
      expect(await item(agent(ack))).toEqual(acknowledged);
      expect(await item(agent(original))).toMatchObject({state: 'answered', decision: second.decision});
      expect(await item(poll(answered))).toMatchObject({state: 'answered', decision: second.decision});
      expect((await item(agent(collect))).state).toBe('claimed');
      expect((await item(agent({...collect, action: 'ack'}))).state).toBe('consumed');
    } finally { await setApproval(true); }
  });

  it('serializes a racing owner opt-out and answer without making a choice on behalf of the user', async () => {
    const p = await open(await bind());
    try {
      const [review] = await Promise.all([submit(answer(p, 'index'), secondTab), setApproval(false)]);
      const after = await item(poll(p));
      expect([200, 503]).toContain(review.status);
      if (review.ok) expect(after).toMatchObject({state: 'answered', decision: {choice_id: 'index'}});
      else expect(after).toMatchObject({state: 'local', decision: null});
    } finally { await setApproval(true); }
  });

  it('keeps the writer independent when Approval is disabled and enables explicit cancellation', async () => {
    const p = await open(await bind());
    vi.stubEnv('PCP_APPROVAL_ENABLED', 'false');
    try {
      expect(await success(inbox())).toMatchObject({items: [], component: {enabled: false, fallback: 'local'}});
      expect((await latest(p.id, owner)).status).toBe(503);
      expect((await poll(p)).status).toBe(503);
      expect((await submit(answer(p))).status).toBe(503);
      const heartbeat = {native_id: p.native_id, run_id: p.run_id, action: 'heartbeat'};
      expect((await lifecycle.POST(request('plugin/lifecycle', token, heartbeat))).status).toBe(200);
    } finally { vi.stubEnv('PCP_APPROVAL_ENABLED', 'true'); }
    expect((await item(poll(p))).decision).toBeNull();
    expect(await item(agent({...p, action: 'cancel', revision: 1}))).toMatchObject({state: 'cancelled', decision: null});
    expect((await submit(answer(p))).status).toBe(409);
  });

  it('replays migrations without changing a live decision, binding, account setting or recorded message', async () => {
    const key = await bind();
    const sync = await import('../src/app/api/v1/plugin/sync/route');
    const message = {external_id: 'fixture', role: 'assistant', content: 'Checking query limits.'};
    const batch = {native_id: key.native_id, run_id: key.run_id, fingerprint: 'a'.repeat(64), messages: [message]};
    expect((await sync.POST(request('plugin/sync', token, batch))).status).toBe(200);
    const p = await open(key);
    const decision = await item(submit(answer(p)));
    const before = await db`SELECT id, ordinal, role, content FROM messages WHERE session_id = ${key.session_id}`;
    const preferences = await db`SELECT component_preferences FROM users WHERE id='owner'`;
    expect(before).toHaveLength(1);
    // Simulate a pre-045 question so replay also exercises the ID backfill.
    await db`DELETE FROM approval_request_ids WHERE id_hash=sha256(uuid_send(${p.id}::uuid))`;
    for (const name of ['043_approval', '044_approval_authority', '045_approval_request_ids',
      '046_session_stats', '047_component_preferences', '048_session_stats_timing',
      '049_session_health', '050_task_assets', '051_conditional_rules', '052_notification_providers',
      '053_task_bridges']) {
      const migration = readFileSync('drizzle/' + name + '.sql', 'utf8');
      await db.unsafe(migration);
      await db.unsafe(migration);
      expect(await db`SELECT version FROM schema_migrations WHERE version = ${name}`).toHaveLength(1);
    }
    expect(await db`SELECT 1 FROM approval_request_ids WHERE id_hash=sha256(uuid_send(${p.id}::uuid))`).toHaveLength(1);
    expect(await item(poll(p))).toEqual(decision);
    expect(await db`SELECT component_preferences FROM users WHERE id='owner'`).toEqual(preferences);
    expect(await db`SELECT id, ordinal, role, content FROM messages WHERE session_id = ${key.session_id}`).toEqual(before);
  });

  it('notifies once for each revised decision, skips obsolete retries and hides a lost binding from the bell', async () => {
    const {encryptBarkKey} = await import('../src/lib/bark');
    const {dispatchNotifications} = await import('../src/lib/notification-dispatch');
    const bell = await import('../src/app/api/v1/notifications/inbox/route');
    const history = await import('../src/app/api/v1/notifications/history/route');
    const received = (browser = owner) =>
      success<{items:{href:string; body:string}[]; unread:number}>(bell.GET(request('notifications/inbox', browser)));
    const recent = () => success<{history:{status:string}[]}>(history.GET(request('notifications/history', owner)));
    const key = await bind();
    await db`INSERT INTO notification_settings(id,user_id,provider,bark_key,subscriptions)
      VALUES ('web','owner','web',NULL,ARRAY['approval.requested']),
             ('web','other','web',NULL,ARRAY['approval.requested']),
             ('revision-test','owner','bark',${encryptBarkKey('fixture-key','owner')},ARRAY['approval.requested'])`;
    const p = {...key, id:randomUUID()};
    try {
      const create = body(p);
      await Promise.all([item(agent(create)), item(agent(create))]);
      const first = await received();
      expect(first).toMatchObject({unread:1,items:[{href:'/approvals?id=' + p.id}]});
      for (const sensitive of [question.title,question.why,question.context,p.session_id,p.native_id]) {
        expect(JSON.stringify(first)).not.toContain(sensitive);
      }
      expect((await received(stranger)).items).toHaveLength(0);
      await item(submit({...ref(p), action:'clarify', text:'Please adjust the fallback.'}));
      const revised = {...p, revision:1, action:'revise', question:{...question, how:'Use the updated fallback.'},
        response:'The fallback has changed.'};
      await Promise.all([item(agent(revised)), item(agent(revised))]);
      expect(await db`SELECT object_revision FROM notification_deliveries WHERE object_id=${p.id} ORDER BY id`)
        .toEqual([{object_revision:1},{object_revision:2}]);
      expect((await received()).items).toHaveLength(2);
      const sent = vi.fn(async () => 'sent' as const);
      expect(await dispatchNotifications(sent)).toBe(2);
      expect(sent).toHaveBeenCalledTimes(1);
      expect((await recent()).history.map(row => row.status).sort()).toEqual(['sent','skipped']);
      await db`UPDATE sessions SET archived=true WHERE id=${p.session_id}`;
      expect(await received()).toMatchObject({items:[],unread:0});
      expect((await recent()).history).toHaveLength(0);
    } finally {
      await db`DELETE FROM notification_settings WHERE id IN ('web','revision-test')`;
    }
  });

  it('queues one private alert per subscribed device, skips revoked access and preserves open questions on delivery failure', async () => {
    const {encryptBarkKey} = await import('../src/lib/bark');
    const {dispatchNotifications} = await import('../src/lib/notification-dispatch');
    const key = await bind();
    for (const [id, user] of [['phone', 'owner'], ['tablet', 'owner'], ['other', 'other']]) {
      const encrypted = encryptBarkKey(id, user);
      await db`INSERT INTO notification_settings (id, user_id, bark_key, subscriptions)
        VALUES (${id}, ${user}, ${encrypted}, ARRAY['approval.requested'])`;
    }
    const p = {...key, id: randomUUID()};
    const create = body(p);
    await Promise.all([item(agent(create)), item(agent(create))]);
    const pending = await db`SELECT user_id, device_id, event_id, fields FROM notification_deliveries
      WHERE kind = 'approval.requested' AND object_id = ${p.id} ORDER BY device_id`;
    expect(pending.map(row => row.device_id)).toEqual(['phone', 'tablet']);
    expect(pending.every(row => row.user_id === 'owner' && row.fields.length === 0)).toBe(true);
    expect(new Set(pending.map(row => row.event_id)).size).toBe(1);
    const sent: string[] = [];
    await dispatchNotifications(async (device, title, message) => {
      sent.push(title + ' ' + message);
      return device === 'phone' ? 'sent' : 'retry';
    });
    expect(sent).toHaveLength(2);
    for (const notification of sent) {
      expect(notification).toContain('https://pcp.test/approvals?id=' + p.id);
      for (const privateField of [question.title, question.why, question.context, p.session_id, p.native_id]) {
        expect(notification).not.toContain(privateField);
      }
    }
    expect(await item(poll(p))).toMatchObject({state: 'open', decision: null});
    await db`UPDATE notification_deliveries SET available_at = now() WHERE object_id = ${p.id}`;
    await db`UPDATE sessions SET archived = true WHERE id = ${p.session_id}`;
    await dispatchNotifications(async (_device, _title, message) => { sent.push(message); return 'sent'; });
    expect(sent).toHaveLength(2);
    expect(await db`SELECT id FROM notification_deliveries WHERE object_id = ${p.id}`).toHaveLength(0);
  });

  it('keeps auto-approval off by default and serializes authenticated account edits across tabs',async()=>{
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

  it('answers a new qualifying request exactly once across retries and retains the policy through delivery',async()=>{
    const binding=await bind(), tablet=await bind(otherDevice), other=await bind(foreign);
    const old={...binding,id:randomUUID()}, original=body(old);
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
      const p={...binding,id:randomUUID()}, create=body(p,{recommended_id:'index'});
      const [first,retry]=await Promise.all([item(agent(create)),item(agent(create))]);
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
      const second=await item(agent(body({...tablet,id:randomUUID()},{recommended_id:null}),otherDevice));
      expect(second.decision).toMatchObject({choice_id:'bounded',auto_approval:snapshot});
      await open(other,{},foreign);
      await toggle(false,.2);
      expect(await item(agent(create))).toEqual(first);
      const delivery={...p,revision:1,decision_id:first.decision!.id};
      expect((await agent({...delivery,action:'consume'},otherDevice)).status).not.toBe(200);
      expect((await item(agent({...delivery,action:'consume'}))).state).toBe('claimed');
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

  it('keeps sensitive, local, tied, threshold-bound and free-text decisions with their reviewers',async()=>{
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
      const local=await item(agent({...body({...binding,id:randomUUID()}),capabilities:[]}));
      expect(local).toMatchObject({state:'local',decision:null});
      const preview=await success<Preview>(submit({action:'preview',items:restricted.map(p=>ref(p))}));
      expect(preview.eligible).toEqual([]);
      const text=restricted[4];
      expect((await submit({...answer(text),reason:' '})).status).toBe(400);
      expect((await item(poll(text))).decision).toBeNull();
      const handled=await item(submit(answer(text)));
      expect(handled.history.at(-1)).toMatchObject({action:'answer',actor:'user:owner'});
      expect(handled.decision?.auto_approval).toBeUndefined();
    } finally {await toggle(false);}
  });

  it('waits for a requested clarification, then checks a qualifying new revision once under the live policy',async()=>{
    const p=await open(await bind());
    await item(submit({...ref(p),action:'clarify',text:'Show the cost.'}));
    const setting=await toggle(true);
    try {
      expect(await item(poll(p))).toMatchObject({state:'clarification',decision:null});
      const revise={...p,action:'revise',revision:1,question:{...question,context:'Less than 50 ms.'},
        response:'The bound is 50 ms.'};
      const [saved,retry]=await Promise.all([item(agent(revise)),item(agent(revise))]);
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
        expect((await agent(body({...p,id:randomUUID()}))).status).toBe(503);
        expect(await item(poll(p,2))).toEqual(saved);
      } finally {await setApproval(true);}
    } finally {await toggle(false);}
  });
});
