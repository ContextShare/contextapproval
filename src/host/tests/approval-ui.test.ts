import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QuestionDetail } from '../src/components/approvals/question';
import { bridgePage } from '../src/components/approvals/task-history-access';
import { AutoApproval, parseDemo } from '../src/components/approvals/controls';
import { questionSchema } from '../src/lib/approval/contract';
import { exchanges, revisions } from '../src/lib/approval/revisions';
import { RecommendationAction, ReviewRecommendations, ReviewResults } from '../src/components/approvals/review';
import type { ApprovalItem } from '../src/lib/approval/contract';
import { checkReview, completeReview, filterQuestions, nextQuestion, planReview, reviewVisible, type Review } from '../src/components/approvals/inbox';

const created = '2030-01-01T00:00:00Z';
const later = '2030-01-01T01:00:00Z';

// Server-render just the dialog body. The shared portal mounts only in a browser.
vi.mock('../src/components/modal', () => ({ Modal: ({ children }: { children: React.ReactNode }) => children }));

function item(id: string, changes: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id, revision: 2, task_id: 'task', project_id: null, session_id: 'session', agent: 'codex',
    native_id: 'native', run_id: 'run', device_id: 'laptop', state: 'open', expires_at: later,
    created_at: created, updated_at: created, clarification: null, decision: null,
    history: [], uncertainty: 1, can_clarify: true, can_local: true,
    question: {
      title: 'Which search strategy?', where: 'Search', how: 'Compare queries', why: 'Time budget',
      context: 'Search a small database', impact: 'normal', urgency: 'normal', recommended_id: 'query',
      options: [
        { id: 'query', label: 'SQL', advantage: 'Fast rollout', drawback: 'Limited recall', confidence: 0.5 },
        { id: 'index', label: 'Index', advantage: 'Ranked results', drawback: 'Migration', confidence: 0.5 },
      ],
    },
    ...changes,
  };
}

describe('Task bridge pagination', () => {
  it('keeps four rows per page and clamps to the last page after filtering or a withdrawal', () => {
    const ids = ['a','b','c','d','e'];
    expect(bridgePage(ids,1)).toEqual({page:1,visible:['a','b','c','d']});
    expect(bridgePage(ids,2)).toEqual({page:2,visible:['e']});
    expect(bridgePage(ids.slice(0,4),2)).toEqual({page:1,visible:['a','b','c','d']});
    expect(bridgePage(ids.filter(id=>id==='e'),2)).toEqual({page:1,visible:['e']});
    expect(bridgePage([],2)).toEqual({page:1,visible:[]});
  });
});

describe('Approval inbox', () => {
  it('accepts only a pinned task document with the bounded sample vocabulary', () => {
    const demo = { asset_id: 'bd1866da-af96-4523-9b48-0bc6c8884444', version: 1, sha256: 'a'.repeat(64) };
    const {question} = item('demo');
    question.options[0].demo = demo;
    expect(questionSchema.parse(question)).toEqual(question);
    for (const bad of [{url:'https://example.org/'}, {version:0}, {task_id:'other'}, {asset_id:'../foo'}, {sha256:'a'}]) {
      expect(questionSchema.safeParse({...question, options:[{...question.options[0],demo:{...demo,...bad}},question.options[1]]}).success).toBe(false);
    }
    const row = {title:'Lint', subtitle:'When code changes', group:'Project', tone:'info', status:'Checked',
      details:[{label:'Example',value:'<img src=x>'}]};
    const view = {label:'Overview',layout:'table',columns:['Rule','Scope','Check'],rows:[row]};
    const sample = {format:'contextshare.ui-demo.v1',sample:true,title:'Rules',views:[view]};
    const doc = {file:{id:demo.asset_id, sha256:demo.sha256, version:1, name:'demo.json'},content:JSON.stringify(sample)};
    expect(parseDemo(doc,demo)).toEqual(sample);
    for (const content of ['{', ' '.repeat(65537), ...[{sample:false},{html:'<b>hi</b>'},{views:[view,view]},
      {views:[{...view,layout:'script'}]},{views:[{...view,rows:Array(61).fill(row)}]}].map(x => JSON.stringify({...sample,...x}))]) {
      expect(parseDemo({...doc,content},demo)).toBeNull();
    }
    for (const bad of [{version:2},{sha256:'b'.repeat(64)},{id:'another'},{name:'demo.html'}]) {
      expect(parseDemo({...doc,file:{...doc.file,...bad}},demo)).toBeNull();
    }
  });
  it('orders uncertainty first, then age and ID, with unscored after a scored zero', () => {
    const questions = [item('z', { uncertainty: null }), item('x', { uncertainty: 0 }),
      item('b'), item('a'), item('latest', { created_at: later })];
    const sorted = filterQuestions(questions, 'inbox', 'all');
    expect(sorted.map(q => q.id)).toEqual(['a', 'b', 'latest', 'x', 'z']);
    expect(questions[0].id).toBe('z');
    expect(filterQuestions(questions, 'inbox', 'unscored')).toEqual([questions[0]]);
  });

  it('moves a saved choice to history before agent pickup and acknowledgment', () => {
    const rows = [item('open'), item('pending', { state: 'clarification' }), item('paused', { state: 'offline' }),
      item('saved', { state: 'answered' }), item('claimed', { state: 'claimed' }), item('done', { state: 'consumed' }),
      item('local', { state: 'local', updated_at: later }), item('expired', { state: 'expired' }), item('cancel', { state: 'cancelled' })];
    expect(filterQuestions(rows, 'inbox', 'all').map(q => q.id)).toEqual(['open', 'paused', 'pending']);
    expect(filterQuestions(rows, 'inbox', 'open')).toEqual([rows[0]]);
    expect(filterQuestions(rows, 'history', 'all').map(q => q.id)).toEqual(['local', 'cancel', 'claimed', 'done', 'expired', 'saved']);
  });

  it('sorts by decision time even for legacy items and late acknowledgments', () => {
    const decision = {id: 'decision', choice_id: 'index', reason: '', at: later};
    const rows = [item('legacy', { state: 'answered', uncertainty: null, decision }),
      item('ack', { state: 'consumed', updated_at: '2030-01-02T00:00:00Z', decision: {...decision, at: created} }),
      item('cancelled', {state: 'cancelled', updated_at: '2030-01-01T00:30:00Z'})];
    expect(filterQuestions(rows, 'history', 'all').map(q => q.id)).toEqual(['legacy', 'cancelled', 'ack']);
  });

  it('advances within the visible queue and wraps past agent waits', () => {
    const rows = [item('a'), item('c', {state: 'clarification'}), item('d', {state: 'offline'}), item('e')];
    expect(nextQuestion(rows, item('b'))?.id).toBe('e');
    expect(nextQuestion(rows, item('f'))?.id).toBe('a');
    expect(nextQuestion(rows.slice(1,3), item('b'))).toBeUndefined();
    expect(nextQuestion([], item('b'))).toBeUndefined();
  });

  it('keeps urgency and impact filters scoped to the inbox', () => {
    const restricted = item('restricted');
    restricted.question.impact = 'security';
    const urgent = item('urgent');
    urgent.question.urgency = 'urgent';
    const rows = [restricted, urgent];
    expect(filterQuestions(rows, 'inbox', 'urgent')).toEqual([urgent]);
    expect(filterQuestions(rows, 'inbox', 'restricted')).toEqual([restricted]);
  });
});

describe('Approval recommendation preview', () => {
  const eligible = { id: 'a', revision: 2, choice_id: 'query' };
  const preview: Review = { preview_id: 'preview', expires_at: later, eligible: [eligible],
    skipped: [{ id: 'b', reason: 'No recommendation' }] };
  const rows = [item('a'), item('b')];

  it('counts all eligible recommendations, including unscored and urgent requests, within the filter', () => {
    const question = rows[0].question;
    const all = [
      item('a', { uncertainty: null }),
      item('b', { question: { ...question, urgency: 'urgent', recommended_id: 'index' } }),
      item('c', { question: { ...question, recommended_id: null } }),
      item('d', { question: { ...question, recommended_id: 'missing' } }),
      item('e', { question: { ...question, impact: 'security' } }),
      item('f', { question: { ...question, impact: 'destructive' } }),
      item('g', { state: 'clarification' }), item('h', { state: 'answered' }),
      item('i', { state: 'claimed' }), item('j', { state: 'offline' }),
      item('k', { state: 'expired' }),
    ];
    const filtered = filterQuestions(all, 'inbox', 'all');
    const plan = planReview(filtered);
    expect(plan.candidates.map(row => row.id)).toEqual(['b', 'a']);
    expect(plan.requested).toEqual(filtered);
    expect(plan.excluded).toHaveLength(6);
    expect(planReview(filterQuestions(all, 'inbox', 'urgent')).candidates).toEqual([all[1]]);
    expect(planReview(filterQuestions(all, 'inbox', 'restricted')).requested).toEqual([]);
  });

  it('preserves every exclusion above 100 matches and never slices a larger eligible batch', () => {
    const handled = Array.from({ length: 100 }, (_, i) => item('handled-' + i, { state: 'answered' }));
    const plan = planReview([...rows, ...handled]);
    expect(plan.requested).toEqual(rows);
    const combined = completeReview(plan, preview);
    expect(combined?.eligible).toBe(preview.eligible);
    expect(combined?.skipped).toHaveLength(101);
    expect(completeReview(plan, { ...preview, skipped: [] })).toBeNull();
    expect(completeReview(plan, { ...preview, eligible: [{ ...eligible, id: handled[0].id }] })).toBeNull();
    expect(reviewVisible(plan.rows, [...rows, ...handled.slice(1)])).toBe(false);
    const limit = Array.from({ length: 100 }, (_, i) => item(String(i)));
    expect(planReview(limit).requested).toHaveLength(100);
    expect(planReview([...limit, ...handled]).requested).toEqual(limit);
    const tooMany = planReview([...limit, item('over')]);
    expect(tooMany.requested).toEqual([]);
    expect(completeReview(tooMany, preview)).toBeNull();
  });

  it('requires current access to eligible and excluded rows while ignoring later arrivals', () => {
    expect(reviewVisible(rows, [item('b'), item('late'), item('a')])).toBe(true);
    expect(reviewVisible(rows, [item('b'), item('late')])).toBe(false);
    expect(reviewVisible(rows, [item('a'), item('late')])).toBe(false);
    expect(reviewVisible(rows, [])).toBe(false);
  });

  it('requires a complete, disjoint partition of the filtered list', () => {
    expect(checkReview(rows, preview)).toBe(true);
    expect(checkReview(rows, { ...preview, skipped: [] })).toBe(false);
    expect(checkReview([rows[0], rows[0]], { ...preview, skipped: [] })).toBe(false);
    expect(checkReview(rows, { ...preview, eligible: [eligible, eligible] })).toBe(false);
    expect(checkReview(rows, { ...preview, skipped: [...preview.skipped, { id: 'a', reason: 'Repeated' }] })).toBe(false);
    expect(checkReview(rows, { ...preview, eligible: [eligible, { ...eligible, id: 'new' }] })).toBe(false);
  });

  it('rejects stale revisions, changed choices and restricted questions', () => {
    expect(checkReview(rows, { ...preview, eligible: [{ ...eligible, revision: 3 }] })).toBe(false);
    expect(checkReview(rows, { ...preview, eligible: [{ ...eligible, choice_id: 'index' }] })).toBe(false);
    for (const impact of ['security', 'destructive'] as const) {
      expect(checkReview([item('a', { question: { ...rows[0].question, impact } }), rows[1]], preview)).toBe(false);
    }
    expect(checkReview([item('a', { state: 'clarification' }), rows[1]], preview)).toBe(false);
    expect(checkReview([item('a', { state: 'expired' }), rows[1]], preview)).toBe(false);
  });
});

describe('Approval review form', () => {
  // Vitest uses the classic JSX transform while Next supplies the automatic runtime.
  beforeAll(() => { vi.stubGlobal('React', React); });
  it('shows the saved threshold and account scope in a collapsed, keyboard-accessible control', () => {
    for (const enabled of [true,false]) {
      const html=renderToStaticMarkup(React.createElement(AutoApproval,{
        policy:{version:3,threshold:.5,enabled},busy:false,save:vi.fn(),
      }));
      expect(html).toContain('<details');
      expect(html).not.toContain('<details open');
      expect(html).toContain(enabled ? 'Below 0.5' : 'Off');
      expect(html).toContain('role="switch"');
      expect(html).toContain('Auto-approve across all sessions');
      expect(html).toContain('Uncertainty below');
      expect(html).toContain('step="0.001"');
      expect(html).toContain('value="0.5"');
    }
  });

  it('distinguishes an automatic decision from the inbox uncertainty and shows required replies', () => {
    const row=item('auto');
    row.question.options[0].requires_text=true;
    expect(render(row)).toContain('Reason required');
    expect(planReview([row]).candidates).toHaveLength(0);
    expect(filterQuestions([row],'inbox','restricted')).toEqual([row]);
    const saved=render({...row,state:'consumed',decision:{id:'choice',choice_id:'index',reason:'',at:later,
      source:'auto_approval',auto_approval:{enabled:true,threshold:.5,version:2,uncertainty:.3,confidence:.7}}});
    expect(saved).toContain('Auto-approved · Option uncertainty 0.3 below 0.5');
    expect(saved).toContain('Confidence 0.7 · Policy v2');
    expect(saved).toContain('Uncertainty 1.00');
    expect(saved).not.toContain('Submit choice');
  });
  it('keeps the preview button outside the radio label, including in history', () => {
    const row = item('review');
    row.question.options[0].demo = {asset_id:'bd1866da-af96-4523-9b48-0bc6c8884444', version:1, sha256:'a'.repeat(64)};
    expect(render(row)).toMatch(/<\/label><div[^>]*><div[^>]*><button[^>]*aria-label="Preview demo for SQL"/);
    expect(render({...row,state:'consumed'})).toContain('Preview demo for SQL');
    expect(render(item('plain'))).not.toContain('Preview demo');
  });
  afterAll(() => { vi.unstubAllGlobals(); });
  const render = (question: ApprovalItem) => renderToStaticMarkup(React.createElement(QuestionDetail, {
    item: question, busy: false, respond: vi.fn(),
  }));

  it('opens the private upload folder from history and removes preview controls on opt-out', async () => {
    const settings = await import('../src/lib/use-component-settings');
    const enabled = vi.spyOn(settings,'useComponentEnabled').mockReturnValue(true);
    const state = vi.spyOn(settings,'useComponentSettingsState');
    const row = item('9d997fb2-f6ad-4cdd-b193-ccce6e18b1c1',{state:'consumed'});
    row.question.options[0].demo = {asset_id:'bd1866da-af96-8523-9b48-0bc6c8884444',version:1,sha256:'b'.repeat(64)};
    try {
      const component = {id:'contextartifacts' as const,available:true,preferred:true,enabled:true};
      state.mockReturnValue({settings:{editable:true,components:[component]}});
      const markup = render(row);
      expect(markup).toContain('href="/artifacts?approval_folder='+row.id+'"');
      expect(markup).toContain('Preview demo for SQL');
      expect(render(item('plain'))).not.toContain('approval_folder');
      enabled.mockReturnValue(false);
      state.mockReturnValue({settings:{editable:true,components:[{...component,preferred:false,enabled:false}]}});
      const hidden = render(row);
      expect(hidden).not.toMatch(/approval_folder|Preview demo|Open in Artifacts/);
      expect(hidden).toContain('Artifacts preview unavailable.');
    } finally {state.mockRestore(); enabled.mockRestore();}
  });

  it('offers saved prompts in order and shows only questions and replies for the selected revision', () => {
    const row = item('changes',{revision:3,revision_label:'1.1'});
    const original = item('first').question;
    original.title = 'Prior prompt';
    original.options[0].demo = {asset_id:'bd1866da-af96-4523-9b48-0bc6c8884444', version:1, sha256:'a'.repeat(64)};
    const base = {at:created, actor:'private-actor', revision:1};
    row.history = [
      {...base, action:'create', question:original, text:null},
      {...base, action:'clarify', text:'Check budget.'},
      {...base, revision:2, action:'revise', question:{...row.question, title:'Second'}, text:'Budget checked.'},
      {...base, revision:2, action:'clarify', text:'Check time.', source_revision:1},
      {...base, revision:3, revision_label:'1.1', action:'revise', question:row.question, text:'Time checked.', source_label:'1'},
      {...base, revision:3, action:'ack', text:'private-decision-id'},
    ];
    const snapshots = revisions(row);
    expect(snapshots.map(r=>r.label)).toEqual(['1.1','2','1']);
    expect(snapshots[2].question).toEqual(original);
    expect(exchanges(row,1)).toHaveLength(2);
    expect(exchanges(row,2)).toEqual([{source:'1',result:'2',question:'Check budget.',answer:'Budget checked.'}]);
    expect(exchanges(row,3)).toEqual([{source:'1',result:'1.1',question:'Check time.',answer:'Time checked.'}]);
    const html = render(row);
    expect(html).toMatch(/<select[^>]*aria-label="Revision"[^]*<option[^>]*value="3"[^>]*>Revision 1\.1<\/option>/);
    expect(html).toContain('Branched from revision 1');
    expect(html).toContain('Branch from revision 1.1');
    expect(html).toContain('Check time.');
    expect(html).toContain('Time checked.');
    expect(html).not.toMatch(/Discussion and history|Check budget|Budget checked|private-actor|private-decision-id|Prior prompt|Preview demo/);
    const closed = render({...row, state:'consumed',can_local:false});
    expect(closed).toContain('source_id=changes and source_revision=3');
    expect(closed).not.toMatch(/type="radio"|Submit choice|Request branch/);
  });

  it('keeps both branching paths unavailable until the waiter can take a new prompt', () => {
    for (const state of ['clarification','answered','claimed','offline'] as const) {
      expect(render(item('pending',{state}))).not.toContain('Branch from revision');
    }
    expect(render(item('legacy',{can_clarify:false}))).not.toContain('Branch from revision');
    const deep = item('deep',{revision_label:'1' + '.1'.repeat(250)});
    expect(render(deep)).not.toContain('Branch from revision');
    expect(render(deep)).toContain('Ask for clarification');
    expect(render({...deep,state:'consumed'})).not.toContain('Copy request');
  });

  it('shows a scoped preview action even for one choice and explains why unavailable actions are disabled', () => {
    const action = (items: ApprovalItem[]) => renderToStaticMarkup(React.createElement(RecommendationAction, {
      plan: planReview(items), scope: 'Urgent', busy: false, open: vi.fn(),
    }));
    const single = action([item('one')]);
    expect(single).toContain('Approve all recommended');
    expect(single).toContain('aria-haspopup="dialog"');
    expect(single).toContain('1 of 1 eligible');
    expect(single).toContain('Urgent');
    expect(single).not.toContain('disabled=""');
    const unavailable = action([item('offline', { state: 'offline' }),
      item('missing', { question: { ...item('missing').question, recommended_id: null } })]);
    expect(unavailable).toContain('disabled=""');
    expect(unavailable).toContain('Agent offline (1)');
    expect(unavailable).toContain('No recommendation (1)');
    const large = action(Array.from({ length: 101 }, (_, i) => item(String(i))));
    expect(large).toContain('101 of 101 eligible');
    expect(large).toContain('disabled=""');
    expect(large).toContain('100 eligible questions or fewer');
  });

  it('focuses the top of a bulk review and identifies same-title questions in results', () => {
    const rows = [item('first-id'), item('second-id')];
    const skipped = [{ id: 'second-id', reason: 'Individual review' }];
    const review: Review = { preview_id: 'preview', expires_at: later, skipped,
      eligible: [{ id: 'first-id', revision: 2, choice_id: 'query' }] };
    const html = renderToStaticMarkup(React.createElement(ReviewRecommendations, {
      preview: { rows, scope: 'Search', review }, busy: false, close: vi.fn(), confirm: vi.fn(),
    }));
    expect(html).toMatch(/<p [^>]*data-autofocus[^>]*tabindex="-1"[^>]*>1 eligible · 1 excluded/i);
    expect(html).not.toMatch(/<button [^>]*data-autofocus/);
    expect(html).toContain('Confirm 1 recommendation');
    expect(html).toContain('Model confidence 50%');
    expect(html).toContain('Uncertainty 1.00');
    const result = renderToStaticMarkup(React.createElement(ReviewResults, {
      rows, result: { accepted: ['first-id'], skipped }, close: vi.fn(),
    }));
    expect(result).toMatch(/<h3 [^>]*data-autofocus[^>]*tabindex="-1"[^>]*>Accepted \(1\)/i);
    expect(result).toMatch(/first-id[^]*Skipped \(1\)[^]*second-id/);
  });

  it('keeps accepted and skipped totals while hiding withdrawn titles, IDs and reasons', () => {
    const result = { accepted: ['withdrawn-accepted', 'current-question-id'],
      skipped: [{ id: 'withdrawn-skipped', reason: 'Private reason' }] };
    const renderResults = (rows: ApprovalItem[]) => renderToStaticMarkup(React.createElement(ReviewResults, {
      rows, result, close: vi.fn(),
    }));
    const partial = renderResults([item('current-question-id')]);
    expect(partial).toContain('Accepted (2)');
    expect(partial).toContain('Skipped (1)');
    expect(partial).toContain('current-question-id');
    expect(partial).not.toMatch(/withdrawn-|Private reason/);
    expect(partial.match(/Question no longer available/g)).toHaveLength(2);
    const withdrawn = renderResults([]);
    expect(withdrawn).toContain('Accepted (2)');
    expect(withdrawn).toContain('Skipped (1)');
    expect(withdrawn).not.toMatch(/withdrawn-|current-question-id|Private reason|Which search strategy/);
    expect(withdrawn.match(/Question no longer available/g)).toHaveLength(3);
  });

  it('does not preselect a recommendation and shows trade-offs with estimates', () => {
    const html = render(item('a'));
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).not.toContain('checked=');
    expect(html).toMatch(/<button [^>]*disabled=""[^>]*>[^]*?Submit choice/);
    for (const text of ['Model confidence 50%', 'Recommended', 'Limited recall', 'Ranked results',
      'Ask for clarification', 'Decide locally', 'href="/tasks/task"', 'href="/dashboard?session=session"']) {
      expect(html).toContain(text);
    }
  });

  it('renders untrusted evidence as text and respects adapter capabilities', () => {
    const q = item('a', { can_clarify: false, uncertainty: null });
    delete q.question.options[0].confidence;
    q.question.options[1].confidence = null;
    q.question.evidence = ['<script>unsafe()</script>'];
    const html = render(q);
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('Ask for clarification');
    expect(html).toContain('Unmeasured');
    expect(html.match(/Model confidence unmeasured/g)).toHaveLength(2);
    expect(html).not.toMatch(/Model confidence [0-9]/);
  });

  it('renders a prior decision without an enabled action or an editable answer', () => {
    const html = render(item('a', { state: 'consumed', can_local: false,
      decision: { id: 'answer', choice_id: 'index', at: later, reason: 'Ranking matters' } }));
    expect(html).toContain('Decision · Index');
    expect(html).toContain('Ranking matters');
    expect(html).toContain('Decided');
    expect(html).not.toMatch(/type="radio"|Submit choice|Ask for clarification|Decide locally/);
  });

  it('distinguishes a client without a waiter from an explicit local fallback', () => {
    const local = item('a', { state: 'local', can_local: false, can_clarify: false });
    const html = render(local);
    expect(html).toContain('Local action required');
    expect(html).toContain('cannot wait for remote decisions');
    expect(html).not.toMatch(/type="radio"|Submit choice|Ask for clarification|Decide locally/);
    const chosen = render({ ...local, history: [{ revision: 2, action: 'local', actor: 'owner', at: later, text: null }] });
    expect(chosen).toContain('Continue on the original device');
    expect(chosen).not.toContain('cannot wait for remote decisions');
  });
});
