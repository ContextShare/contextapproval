import { expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { ApprovalItem, Question } from '../src/lib/approval/contract';
import { question, ref, type Auth, type Binding, type Prompt } from './approval-fixtures';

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
