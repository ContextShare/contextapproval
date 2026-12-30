import { expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { ApprovalItem, Question } from '../src/lib/approval/contract';
import type { ApprovalFolderQuery, DemoReference } from '../src/lib/artifact-preview';
import { answer, question, ref, type Auth, type Binding, type Prompt } from './approval-fixtures';

function pin(id:string, revision:number, option:string, html:string) {
  const sha256 = createHash('sha256').update(html).digest('hex');
  const input = ['pcp.approval.html.v1',id.toLowerCase(),revision,option,sha256];
  const raw = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const variant = (8 | (parseInt(raw[16],16) & 3)).toString(16);
  const asset_id = [raw.slice(0,8),raw.slice(8,12),'8'+raw.slice(13,16),variant+raw.slice(17,20),raw.slice(20,32)].join('-');
  return {asset_id,version:1,sha256};
}

const tiny = '\ufeff<main>First draft · 雪</main>\n';
function upload(p:Prompt, revision = 1, html = tiny) {
  const first = question.options[0];
  const demo = pin(p.id,revision,first.id,html);
  const options = [{...first,demo},question.options[1]];
  return {question:{...question,options},previews:[{option_id:first.id,html}]};
}

export function htmlCases({db,bind,body,agent,item,submit,poll,foreign}: {
  db: () => ReturnType<typeof postgres>;
  bind: (auth?:string) => Promise<Binding>;
  body: (p: Prompt, changes?:Partial<Question>) => object;
  agent: (b:object, auth?:Auth) => Promise<Response>;
  item: (r:Promise<Response>) => Promise<ApprovalItem>;
  submit: (b:object) => Promise<Response>;
  poll: (p:Prompt, revision?:number) => Promise<Response>;
  foreign: string;
}) {
  const fresh = async () => ({...await bind(),id:randomUUID()});
  const ask = (p:Prompt,revision:number,source_revision?:number) => item(submit({
    ...ref(p,revision),action:'clarify',text:'Please adjust.',source_revision,
  }));
  async function reject(payload:object, code = 'INVALID_PREVIEW', status = 400) {
    const res = await agent(payload);
    expect(await res.json()).toMatchObject({code});
    expect(res.status).toBe(status);
  }

  const project = async (p: Prompt, primary = false) => {
    const id = randomUUID(), raw = db();
    await raw`INSERT INTO projects(id,canonical_key,display_name,owner_user_id) VALUES (${id},${id},${id},'owner')`;
    await raw`INSERT INTO task_projects(task_id,project_id,is_primary) VALUES (${p.task_id},${id},${primary})`;
    return id;
  };
  const reviewer = (userId = 'owner') => ({kind:'user' as const, userId, displayName:'Reviewer',isAdmin:true});
  async function folders(query: Partial<ApprovalFolderQuery>, owner?: string) {
    const {db:app} = await import('../src/lib/db');
    const {approvalFolders} = await import('../src/lib/approval/html-previews');
    return app.transaction(tx => approvalFolders(tx,reviewer(owner),{page:1,...query}));
  }
  async function read(p: Prompt, pin: DemoReference, owner?: string) {
    const {db:app} = await import('../src/lib/db');
    const {readApprovalPreview} = await import('../src/lib/approval/html-previews');
    return app.transaction(tx => readApprovalPreview(tx,reviewer(owner),p.id,p.task_id,pin));
  }

  async function link(p: Prompt, project: string, userId = 'owner', isAdmin = true) {
    const {db:app} = await import('../src/lib/db');
    const {pinApprovalFolder} = await import('../src/extensions/approval/server');
    return app.transaction(tx => pinApprovalFolder(tx,{...reviewer(userId),isAdmin},p.id,project));
  }

  it('requires a current admin owner for an explicit unowned project and keeps its original ownership class', async () => {
    const raw = db(), p = await fresh(), id = await project(p,true);
    await raw`UPDATE projects SET owner_user_id=NULL WHERE id=${id}`;
    await item(agent({...body(p),...upload(p)}));
    const taskOnly = await folders({approval:p.id});
    expect(taskOnly).toMatchObject({folder:{project_id:null}});
    expect(taskOnly).not.toHaveProperty('folder.pin_project');
    expect(await link(p,id)).toBeNull();
    await raw`UPDATE users SET is_admin=true WHERE id='owner'`;
    try {
      const q = {...p,id:randomUUID()};
      const attached = await item(agent({...body(q),...upload(q)}));
      const pin = attached.question.options[0].demo!;
      expect(attached.project_id).toBeNull();
      expect(JSON.stringify(attached)).not.toContain(id);
      expect(await folders({project:id})).toMatchObject({total:1,folders:[{id:q.id,project_id:id}]});
      expect(await read(q,pin)).toMatchObject({content:tiny});
      expect(await raw`SELECT project_id,legacy_unowned FROM approval_preview_projects WHERE approval_id=${q.id}`)
        .toEqual([{project_id:id,legacy_unowned:true}]);
      await ask(q,1);
      const revise = {...q,action:'revise',revision:1,response:'Retained',question:attached.question};
      async function hidden() {
        expect(await folders({approval:q.id})).toBeNull();
        expect(await folders({project:id})).toMatchObject({total:0});
        expect(await read(q,pin)).toBeNull();
        await reject(revise,'DEMO_UNAVAILABLE',409);
        await reject({...revise,...upload(q,2)},'DEMO_UNAVAILABLE',409);
      }
      await raw`UPDATE users SET is_admin=false WHERE id='owner'`;
      await hidden();
      await raw`UPDATE users SET is_admin=true WHERE id='owner'`;
      await raw`UPDATE projects SET owner_user_id='owner' WHERE id=${id}`;
      await hidden();
      await raw`UPDATE projects SET owner_user_id='other' WHERE id=${id}`;
      await hidden();
      const foreign = {...p,id:randomUUID()};
      await item(agent({...body(foreign),...upload(foreign)}));
      expect(await folders({approval:foreign.id})).toMatchObject({folder:{project_id:null}});
      expect(await link(foreign,id)).toBeNull();
      await raw`UPDATE projects SET owner_user_id=NULL,archived=true WHERE id=${id}`;
      await hidden();
      await raw`UPDATE projects SET archived=false WHERE id=${id}`;
      await raw`DELETE FROM task_projects WHERE task_id=${q.task_id} AND project_id=${id}`;
      await hidden();
      await raw`INSERT INTO task_projects(task_id,project_id) VALUES (${q.task_id},${id})`;
      expect(await item(agent(revise))).toMatchObject({revision:2});
    } finally { await raw`UPDATE users SET is_admin=false WHERE id='owner'`; }
  });

  it('links one task-only folder once, rechecks the chosen project and preserves its decision and pages', async () => {
    const raw = db(), p = await fresh();
    const original = await item(agent({...body(p),...upload(p)}));
    const settled = await item(submit(answer(p)));
    const before = await raw`SELECT * FROM approval_questions WHERE id=${p.id}`;
    const pages = await raw`SELECT * FROM approval_html_previews WHERE approval_id=${p.id}`;
    const id = await project(p,true), second = await project(p);
    await raw`UPDATE projects SET owner_user_id=NULL WHERE id=${id}`;
    await raw`UPDATE users SET is_admin=true WHERE id IN ('owner','other')`;
    try {
      expect(await folders({approval:p.id})).toMatchObject({folder:{project_id:null,pin_project:{id,name:id}}});
      expect(await link(p,id,'other')).toBeNull();
      expect(await link(p,id,'owner',false)).toBeNull();
      expect(await link(p,second)).toBeNull();
      const empty = {...p,id:randomUUID()};
      await item(agent(body(empty)));
      expect(await link(empty,id)).toBeNull();
      await raw`UPDATE task_projects SET is_primary=(project_id=${second}) WHERE task_id=${p.task_id}`;
      expect(await link(p,id)).toBeNull();
      await raw`UPDATE task_projects SET is_primary=(project_id=${id}) WHERE task_id=${p.task_id}`;
      await raw`UPDATE users SET component_preferences='{"contextapproval":false}' WHERE id='owner'`;
      expect(await link(p,id)).toBeNull();
      await raw`UPDATE users SET component_preferences='{}' WHERE id='owner'`;
      expect(await raw`SELECT * FROM approval_preview_projects WHERE approval_id=${p.id}`).toHaveLength(0);
      const [first,retry] = await Promise.all([link(p,id),link(p,id)]);
      expect(first).toMatchObject({folder:{id:p.id,project_id:id,file_count:1}});
      expect(first).not.toHaveProperty('folder.pin_project');
      expect(retry).toEqual(first);
      expect(await raw`SELECT project_id,legacy_unowned FROM approval_preview_projects WHERE approval_id=${p.id}`)
        .toEqual([{project_id:id,legacy_unowned:true}]);
      await raw`UPDATE task_projects SET is_primary=(project_id=${second}) WHERE task_id=${p.task_id}`;
      expect(await link(p,id)).toEqual(first);
      expect(await link(p,second)).toBeNull();
      await raw`UPDATE users SET is_admin=false WHERE id='owner'`;
      expect(await link(p,id)).toBeNull();
      expect(await folders({approval:p.id})).toBeNull();
      await raw`UPDATE users SET is_admin=true WHERE id='owner'`;
      expect(await item(poll(p))).toEqual(settled);
      expect(await raw`SELECT * FROM approval_questions WHERE id=${p.id}`).toEqual(before);
      expect(await raw`SELECT * FROM approval_html_previews WHERE approval_id=${p.id}`).toEqual(pages);
      await raw`DELETE FROM task_projects WHERE task_id=${p.task_id} AND project_id=${id}`;
      expect(await link(p,id)).toBeNull();
      expect(await link(p,second)).toBeNull();
      expect(await read(p,original.question.options[0].demo!)).toBeNull();
      expect(await item(poll(p))).toEqual(settled);
    } finally { await raw`UPDATE users SET is_admin=false,component_preferences='{}' WHERE id IN ('owner','other')`; }
  });

  it('rejects a proposed folder link after the original session moves to a project', async () => {
    const raw = db(), moved = await fresh();
    await item(agent({...body(moved),...upload(moved)}));
    const target = await project(moved);
    expect(await folders({approval:moved.id})).toMatchObject({folder:{pin_project:{id:target}}});
    await raw`UPDATE sessions SET project_id=${target} WHERE id=${moved.session_id}`;
    expect(await link(moved,target)).toBeNull();
    expect(await folders({approval:moved.id})).toBeNull();
  });

  it('honors old history pins and never converts an owned project into an admin-only unowned pin', async () => {
    const raw = db(), old = await fresh(), manual = {...old,id:randomUUID()};
    await item(agent({...body(old),...upload(old)}));
    await item(agent({...body(manual),...upload(manual)}));
    const id = await project(old);
    await raw`UPDATE approval_questions SET history=jsonb_set(history,'{0,preview_project_id}',to_jsonb(${id}::text))
      WHERE id=${old.id}`;
    expect(await folders({approval:old.id})).toMatchObject({folder:{project_id:id}});
    expect(await link(old,id)).toBeNull();
    expect(JSON.stringify(await item(poll(old)))).not.toContain(id);
    expect(await link(manual,id,'owner',false)).toMatchObject({folder:{project_id:id}});
    expect(await raw`SELECT legacy_unowned FROM approval_preview_projects WHERE approval_id=${manual.id}`)
      .toEqual([{legacy_unowned:false}]);
    await raw`UPDATE users SET is_admin=true WHERE id='owner'`;
    try {
      await raw`UPDATE projects SET owner_user_id=NULL WHERE id=${id}`;
      for (const q of [old,manual]) {
        expect(await folders({approval:q.id})).toBeNull();
        expect(await link(q,id)).toBeNull();
      }
    } finally { await raw`UPDATE users SET is_admin=false WHERE id='owner'`; }
  });

  it('pins the task primary at first upload without moving the writer or its historical approvals', async () => {
    const raw = db(), prior = await fresh();
    await item(agent(body(prior)));
    const history = await item(agent({...prior,action:'cancel',revision:1}));
    const primary = await project(prior,true), other = await project(prior);
    const p = {...prior,id:randomUUID()};
    const create = {...body(p),...upload(p),source_id:prior.id,source_revision:1};
    const first = await item(agent(create));
    expect(first).toMatchObject({project_id:null,revision_label:'1.1'});
    expect(JSON.stringify(first)).not.toContain(primary);
    expect(await raw`SELECT project_id FROM sessions WHERE id=${prior.session_id}`).toEqual([{project_id:null}]);
    expect(await item(poll(prior))).toEqual(history);
    const expected = {id:p.id,project_id:primary,project_name:primary,file_count:1};
    expect(await folders({approval:p.id})).toMatchObject({folder:expected});
    expect(await folders({project:primary})).toMatchObject({total:1,folders:[expected]});
    expect(await folders({task:p.task_id})).toMatchObject({total:1,folders:[expected]});
    expect(await folders({project:other})).toMatchObject({total:0});
    expect(await folders({approval:p.id},'other')).toBeNull();
    const pin = first.question.options[0].demo!;
    expect(await read(p,pin)).toMatchObject({content:tiny});
    expect(await read(p,pin,'other')).toBeNull();
    await raw`UPDATE task_projects SET is_primary=(project_id=${other}) WHERE task_id=${p.task_id}`;
    expect(await item(agent(create))).toEqual(first);
    await ask(p,1);
    const next = await item(agent({...p,action:'revise',revision:1,response:'Updated',...upload(p,2)}));
    expect(next.project_id).toBeNull();
    expect(await folders({approval:p.id})).toMatchObject({folder:{...expected,file_count:2}});
    await item(agent({...p,action:'cancel',revision:2}));
    const branch = {...p,id:randomUUID()};
    await item(agent({...body(branch),source_id:p.id,source_revision:1,...upload(branch)}));
    expect(await folders({approval:branch.id})).toMatchObject({folder:{project_id:other}});
    expect(await item(poll(prior))).toEqual(history);
  });

  it('checks the exact task link, active owner and project on every folder, read and pin reuse', async () => {
    const raw = db(), p = await fresh(), id = await project(p);
    await item(agent(body(p)));
    await ask(p,1);
    const first = await item(agent({...p,action:'revise',revision:1,response:'Attached',...upload(p,2)}));
    const pin = first.question.options[0].demo!;
    expect(JSON.stringify(first)).not.toContain(id);
    expect(await folders({approval:p.id})).toMatchObject({folder:{project_id:id}});
    await ask(p,2);
    const reuse = {...p,action:'revise',revision:2,response:'Keep this',question:first.question};
    async function hidden() {
      expect(await folders({approval:p.id})).toBeNull();
      expect(await folders({project:id})).toMatchObject({total:0});
      expect(await folders({task:p.task_id})).toMatchObject({total:0});
      expect(await read(p,pin)).toBeNull();
      await reject(reuse,'DEMO_UNAVAILABLE',409);
      await reject({...reuse,...upload(p,3)},'DEMO_UNAVAILABLE',409);
      expect(await item(poll(p,2))).toMatchObject({state:'clarification',revision:2});
    }
    await raw`UPDATE projects SET archived=true WHERE id=${id}`;
    await hidden();
    await raw`UPDATE projects SET archived=false,owner_user_id='other' WHERE id=${id}`;
    await hidden();
    await raw`UPDATE projects SET owner_user_id='owner' WHERE id=${id}`;
    await raw`DELETE FROM task_projects WHERE task_id=${p.task_id} AND project_id=${id}`;
    await project(p,true);
    await hidden();
    await raw`INSERT INTO task_projects(task_id,project_id) VALUES (${p.task_id},${id})`;
    expect(await item(agent(reuse))).toMatchObject({revision:3});
    expect(await folders({approval:p.id})).toMatchObject({folder:{project_id:id,file_count:1}});
    expect(await read(p,pin)).toMatchObject({content:tiny});
  });

  it('keeps task-only folders unassigned and honors the waiting session project over explicit links', async () => {
    const raw = db(), p = await fresh();
    const create = {...body(p),...upload(p)};
    const first = await item(agent(create));
    const a = await project(p), b = await project(p);
    const fallback = async () => {
      const q = {...p,id:randomUUID()};
      await item(agent({...body(q),...upload(q)}));
      expect(await folders({approval:q.id})).toMatchObject({folder:{project_id:null,project_name:null}});
    };
    await fallback();
    await raw`UPDATE task_projects SET is_primary=true WHERE task_id=${p.task_id}`;
    await fallback();
    await raw`UPDATE task_projects SET is_primary=false WHERE project_id=${b}`;
    await raw`UPDATE projects SET archived=true WHERE id=${a}`;
    await fallback();
    await raw`UPDATE projects SET archived=false,owner_user_id='other' WHERE id=${a}`;
    await fallback();
    await raw`UPDATE projects SET owner_user_id='owner' WHERE id=${a}`;
    expect(await item(agent(create))).toEqual(first);
    await ask(p,1);
    await item(agent({...p,action:'revise',revision:1,response:'Revision',...upload(p,2)}));
    expect(await folders({approval:p.id})).toMatchObject({folder:{project_id:null,file_count:2}});
    const linked = {...p,id:randomUUID()};
    const direct = {...body(linked),...upload(linked)};
    const reply = await item(agent(direct));
    expect(reply.project_id).toBeNull();
    expect(JSON.stringify(reply)).not.toContain(a);
    expect(await folders({approval:linked.id})).toMatchObject({folder:{project_id:a}});
    await raw`DELETE FROM task_projects WHERE task_id=${p.task_id} AND project_id=${a}`;
    expect(await item(agent(direct))).toEqual(reply);
    expect(await folders({approval:linked.id})).toBeNull();
    const assigned = await fresh();
    await project(assigned,true);
    await raw`UPDATE sessions SET project_id=${b} WHERE id=${assigned.session_id}`;
    expect(await item(agent({...body(assigned),...upload(assigned)}))).toMatchObject({project_id:b});
    expect(await folders({approval:assigned.id})).toMatchObject({folder:{project_id:b}});
    expect(await link(assigned,b)).toBeNull();
    await raw`UPDATE users SET is_admin=true WHERE id='owner'`;
    try {
      await raw`UPDATE projects SET owner_user_id=NULL WHERE id=${b}`;
      expect(await folders({approval:assigned.id})).toBeNull();
      const another = {...assigned,id:randomUUID()};
      await reject({...body(another),...upload(another)},'DEMO_UNAVAILABLE',409);
    } finally { await raw`UPDATE users SET is_admin=false WHERE id='owner'`; }
  });

  it('rejects invalid UTF-8 before hashing an uploaded page', async () => {
    const {readBody} = await import('../src/lib/approval/http');
    const bytes = new TextEncoder().encode('{"previews":[{"html":"x"}]}');
    const body = () => readBody(new Request('https://pcp.test/api/v1/plugin/approvals',{method:'POST',body:bytes}));
    expect(await body()).toEqual({previews:[{html:'x'}]});
    bytes[bytes.indexOf(120)] = 255;
    await expect(body()).rejects.toMatchObject({status:400,code:'INVALID_REQUEST'});
  });

  it('adds one immutable page per revision, recovers retries, and carries only pins into history', async () => {
    const raw = db(), p = await fresh();
    const create = {...body(p),...upload(p)};
    const [first,retry] = await Promise.all([item(agent(create)),item(agent(create))]);
    expect(retry).toEqual(first);
    expect(first.question).toEqual(create.question);
    expect(JSON.stringify(first)).not.toContain('First draft');
    const changed = {...create,previews:[{option_id:'bounded',html:'<p>changed</p>'}]};
    await reject(changed);
    await reject({...create,previews:undefined});
    await ask(p,1);
    const updated = '<article>Second draft</article>';
    const revise = {...p,action:'revise',revision:1,response:'Adjusted',...upload(p,2,updated)};
    const [second,again] = await Promise.all([item(agent(revise)),item(agent(revise))]);
    expect(again).toEqual(second);
    await reject({...revise,previews:create.previews});
    await reject({...revise,previews:undefined});
    await reject({...revise,...upload(p,2,'<p>Other</p>')},'STALE_REVISION',409);
    expect(JSON.stringify(await item(poll(p,2)))).not.toMatch(/First draft|Second draft|previews/);
    await ask(p,2,1);
    const reused = await item(agent({...p,action:'revise',revision:2,response:'Old one',question:create.question}));
    expect(reused).toMatchObject({revision:3,revision_label:'1.1',question:create.question});
    expect(reused.history.filter(e=>e.question).map(e=>e.question)).toEqual([create.question,revise.question,create.question]);
    expect(await raw`SELECT revision,html FROM approval_html_previews WHERE approval_id=${p.id} ORDER BY revision`)
      .toEqual([{revision:1,html:tiny},{revision:2,html:updated}]);
    expect(await raw`SELECT id FROM task_assets WHERE task_id=${p.task_id}`).toHaveLength(0);
    await item(agent({...p,action:'cancel',revision:3}));
    const branch = {...p,id:randomUUID()};
    await reject({...body(branch),source_id:p.id,source_revision:1,question:create.question},'DEMO_UNAVAILABLE',409);
    expect(await item(agent({...body(branch),source_id:p.id,source_revision:1,...upload(branch)})))
      .toMatchObject({revision:1,revision_label:'1.2'});
    await item(agent({...branch,action:'cancel',revision:1}));
  });

  it('rejects malformed, oversized or mismatched pages without reserving a request or changing a head', async () => {
    const raw = db(), p = await fresh();
    const good = {...body(p),...upload(p)};
    const page = good.previews[0];
    const demo = good.question.options[0].demo!;
    for (const patch of [
      {previews:[]}, {previews:[page,page]}, {previews:[{...page,option_id:'missing'}]},
      {previews:[{...page,option_id:'index'}]}, {previews:[{...page,path:'elsewhere'}]}, {project_id:'submitted'},
      {question}, upload(p,2), upload(p,1,'\n\t '), upload(p,1,'é'.repeat(8192)+'x'), upload(p,1,'<p>\u0000</p>'),
      upload(p,1,'<p>\ud800</p>'), upload(p,1,'<p>\u0001</p>'), upload(p,1,'<p>Bearer abcdefghijk</p>'),
      upload(p,1,'<p>'+('b'.repeat(64))+'</p>'),
    ]) await reject({...good,...patch});
    for (const patch of [{version:2},{asset_id:randomUUID()},{sha256:'0'.repeat(64)},{sha256:'bad'}]) {
      const options = [{...question.options[0],demo:{...demo,...patch}},question.options[1]];
      await reject({...good,question:{...question,options}});
    }
    const three = (pages:string[]) => {
      const previews = ['bounded','index','combined'].map((option_id,i) => ({option_id,html:pages[i]}));
      const options = previews.map(({option_id,html},i) => ({
        ...question.options[0],id:option_id,confidence:i ? 0.4 : 0.2,demo:pin(p.id,1,option_id,html),
      }));
      return {...body(p,{options}),previews};
    };
    await reject(three(['x'.repeat(16384),'y'.repeat(16384),'z'.repeat(8193)]));
    await reject(three(['\\'.repeat(16384),'\\'.repeat(16384),'\\'.repeat(8192)]),'INVALID_REQUEST');
    expect(await raw`SELECT id FROM approval_questions WHERE id=${p.id}`).toHaveLength(0);
    expect(await raw`SELECT * FROM approval_html_previews WHERE approval_id=${p.id}`).toHaveLength(0);
    const limit = three(['é'.repeat(8192),'y'.repeat(16384),'z'.repeat(8192)]);
    await item(agent(limit));
    await reject({...p,action:'poll',revision:1,previews:[page]});
    expect(await raw`SELECT sum(octet_length(html))::int AS n FROM approval_html_previews WHERE approval_id=${p.id}`)
      .toEqual([{n:40960}]);
    await ask(p,1);
    await reject({...p,action:'revise',revision:1,response:'Bad',...upload(p,2),previews:[page,page]});
    expect(await item(poll(p))).toMatchObject({revision:1,state:'clarification'});
    await item(agent({...p,action:'cancel',revision:1}));
  });

  it('rejects cross-task or cross-option copies, local requests, disabled components and transferred projects', async () => {
    const raw = db(), p = await fresh();
    const create = {...body(p),...upload(p)};
    const denied = (request:object) => reject(request,'DEMO_UNAVAILABLE',409);
    await denied({...create,capabilities:[]});
    expect([401,403]).toContain((await agent(create,foreign)).status);
    const other = await fresh();
    expect((await agent({...create,task_id:other.task_id})).status).toBe(403);
    const project = randomUUID();
    await raw`INSERT INTO projects(id,canonical_key,display_name,owner_user_id)
      VALUES (${project},${project},'Private project','other')`;
    await raw`UPDATE sessions SET project_id=${project} WHERE id=${p.session_id}`;
    await denied(create);
    await raw`UPDATE projects SET owner_user_id='owner' WHERE id=${project}`;
    await raw`UPDATE users SET component_preferences='{"contextartifacts":false}' WHERE id='owner'`;
    try { await denied(create); }
    finally { await raw`UPDATE users SET component_preferences='{}' WHERE id='owner'`; }
    const first = await item(agent(create));
    expect(first.project_id).toBe(project);
    await denied(body(other,first.question));
    await ask(p,1);
    const options = [question.options[0],{...question.options[1],demo:first.question.options[0].demo}];
    const revise = {...p,action:'revise',revision:1,response:'Wrong option',question:{...question,options}};
    await denied(revise);
    await raw`UPDATE users SET component_preferences='{"contextartifacts":false}' WHERE id='owner'`;
    try {
      await denied({...revise,...upload(p,2)});
      expect(await item(agent(create))).toMatchObject({revision:1,state:'clarification'});
    } finally { await raw`UPDATE users SET component_preferences='{}' WHERE id='owner'`; }
    expect(await raw`SELECT revision FROM approval_html_previews WHERE approval_id=${p.id}`).toEqual([{revision:1}]);
    await item(agent({...p,action:'cancel',revision:1}));
  });
}
