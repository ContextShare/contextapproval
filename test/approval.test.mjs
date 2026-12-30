import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uncertainty, compareItems, automaticChoice, individualReview, previewDefaults, recheckDefaults } from '../src/index.mjs';

const key = n => 'ac1a9a21-d69a-428a-bf5d-' + String(n).padStart(12, '0');
const ref = (n, revision = 1) => ({id:key(n), revision});
const item = (n, fields = {}) => ({
  ...ref(n), state:'open', created_at:'2026-01-01T12:00:00.000Z',
  question:{impact:'normal', title:'Private question', recommended_id:'first',
    options:[{id:'first'}, {id:'second'}]}, ...fields,
});
const score = (...p) => uncertainty(p.map(confidence => ({confidence})));

test('normalizes different option counts and handles zero weights', () => {
  assert.equal(score(1,0), 0);
  assert.equal(score(0,1,0), 0);
  assert.equal(score(.5,.5), 1);
  assert.equal(score(.25,.25,.25,.25), 1);
  assert.ok(Math.abs(score(.95,.05) - .286397) < .000001);
  assert.ok(score(.55,.45) > .99);
  assert.ok(Math.abs(score(.333,.333,.333)-1) < 1e-12);
  assert.notEqual(score(.5,.501), null);
});

test('missing, non-finite and contradictory estimates stay unscored', () => {
  for (const values of [[],[1],[null,1],[undefined,1],['0',1],[-1,2],[.4,.59],
    [.5,.502],[NaN,1],[0,Infinity],Array(13).fill(1/13)]) assert.equal(score(...values), null);
  assert.equal(uncertainty([{}, null]), null);
  assert.equal(uncertainty(Array(2)), null);
});

const proposal = (...weights) => ({impact:'normal',recommended_id:'a',
  options:weights.map((confidence,i)=>({id:String.fromCharCode(97+i),label:'Plan '+(i+1),confidence}))});

test('the unique highest confidence wins, independently of recommendation and inbox entropy', () => {
  const q = proposal(.45,.55);
  assert.ok(uncertainty(q.options)>.99);
  assert.deepEqual(automaticChoice(q,.5),{choice_id:'b',confidence:.55,uncertainty:.45});
  assert.deepEqual(automaticChoice({...q,recommended_id:null},.5),automaticChoice(q,.5));
  assert.equal(automaticChoice(proposal(.32,.35,.33),.7).choice_id,'b');
  assert.equal(automaticChoice(proposal(0,1),.001).uncertainty,0);
});

test('uses a strict decimal boundary and never breaks ties or completes missing estimates', () => {
  for (const [scores,limit] of [
    [[.8,.2],.2],[[.5,.25,.25],.5],[[.4,.4,.2],.9],[[.5,.5],1],[[.2,.3,.5],.3],
    [[.9,null],.5],[[.9,undefined],.5],[[1.01,-.01],.5],[[.65,.25],.5],
  ]) assert.equal(automaticChoice(proposal(...scores),limit),null);
  assert.equal(automaticChoice(proposal(.8001,.1999),.2).choice_id,'a');
  for (const invalid of [-1,0,1.1,.1234,NaN,Infinity,'0.5',null]) {
    assert.equal(automaticChoice(proposal(.9,.1),invalid),null);
  }
  assert.equal(automaticChoice({},.5),null);
});

test('manual and text-dependent choices need individual review and never fall through to a lower score', () => {
  const q=proposal(.7,.3);
  const option = patch=>({...q,options:[{...q.options[0],...patch},q.options[1]]});
  for (const question of [
    {...q,impact:'destructive'},{...q,impact:'security'},{...q,manual_only:true},
    {...q,how:'Enter a name in the Reason field.'},{...q,why:'Manual review required.'},option({requires_text:true}),
    option({label:'Other (specify)'}),option({label:'Write in another answer'}),
    option({label:'Provide a custom URL'}),option({label:'Clarify with me first'}),
  ]) {
    assert.ok(individualReview(question,'a'));
    assert.equal(automaticChoice(question,.9),null);
    assert.deepEqual(previewDefaults([ref(1)],[item(1,{question})]).eligible,[]);
  }
  const custom=option({id:'free_text'});
  assert.equal(automaticChoice(custom,.5),null);
  for (const label of ['Custom answer','Manual input','Custom (enter value)']) {
    assert.equal(automaticChoice(option({label}),.5),null);
  }
  for (const label of ['Custom CSS','Manual deployment']) {
    const id=label.toLowerCase().replace(' ','-');
    assert.equal(automaticChoice(option({id,label}),.5).choice_id,id);
  }
  assert.ok(individualReview({impact:'normal',options:{}},'a'));
  assert.ok(individualReview(option({label:2}),'a'));
  assert.ok(individualReview(option({id:42}),42));
  assert.ok(individualReview(q,'missing'));
  assert.equal(automaticChoice({...q,options:[q.options[0],{...q.options[1],requires_text:true}]},.5).choice_id,'a');
});

test('highest uncertainty first, then oldest, then UUID, unscored last', () => {
  const rows = [item(6,{uncertainty:null}),item(4,{uncertainty:1}),item(1,{uncertainty:0}),
    item(5,{uncertainty:1,created_at:'2025-12-31T12:00:00.000Z'}),item(2,{uncertainty:1})];
  assert.deepEqual(rows.sort(compareItems).map(row => row.id),[5,2,4,1,6].map(key));
});

test('keeps selected order, ignores new arrivals and returns no context fields', () => {
  const selection = [ref(2), ref(3), ref(1)];
  const rows = [item(1), item(4), item(2)];
  const before = structuredClone([selection,rows]);
  const result = previewDefaults(selection,rows);
  assert.deepEqual(result, {
    eligible:[{...ref(2),choice_id:'first'},{...ref(1),choice_id:'first'}],
    skipped:[{id:key(3),reason:'No longer available to this account'}],
  });
  assert.deepEqual([selection,rows],before);
});

test('requires an open matching revision and a valid normal-impact recommendation', () => {
  const question = item(1).question;
  for (const [patch,expected] of [
    [{revision:2},'Changed since review'],
    ...['offline','expired','claimed','consumed','local','cancelled','answered','clarification']
      .map(state => [{state},'Unavailable for bulk review ('+state+')']),
    ...['security','destructive',null].map(impact => [{question:{...question,impact}},'Individual review required']),
    [{question:{...question,recommended_id:null}},'No recommendation'],
    [{question:{...question,recommended_id:'bogus'}},'Invalid recommendation'],
    [{question:{...question,options:[{id:'first'},{id:'first'}]}},'Invalid recommendation'],
    [{state:'secret input'},'Invalid question state'],
  ]) {
    assert.deepEqual(previewDefaults([ref(1)],[item(1,patch)]),
      {eligible:[],skipped:[{id:key(1), reason:expected}]});
  }
});

test('filters a captured preview after loss of access, changed choices or revised questions', () => {
  const {eligible} = previewDefaults([ref(1),ref(2),ref(3),ref(4)], [1,2,3,4].map(n => item(n)));
  assert.deepEqual(recheckDefaults(eligible, [
    item(4), item(2,{question:{...item(2).question,recommended_id:'second'}}),
    item(3,{revision:2}), item(5),
  ]),{eligible:[{...ref(4),choice_id:'first'}],skipped:[
    {id:key(1),reason:'No longer available to this account'},
    {id:key(2),reason:'Recommendation changed'},
    {id:key(3),reason:'Changed since review'},
  ]});
});

test('rejects ambiguous, duplicate and oversized selections', () => {
  assert.throws(() => previewDefaults([], []));
  assert.throws(() => previewDefaults([ref(1),{...ref(1),id:key(1).toUpperCase()}], []));
  assert.throws(() => previewDefaults([ref(1)], [item(1),item(1)]));
  assert.throws(() => previewDefaults([{id:'invalid',revision:1}], []));
  assert.throws(() => previewDefaults([ref(1,0)], []));
  assert.throws(() => recheckDefaults([ref(1)],[item(1)]));
  const max = Array.from({length:100},(_,i) => ref(i));
  assert.equal(previewDefaults(max,[]).skipped.length,100);
  assert.throws(() => previewDefaults([...max,ref(100)], []));
});

test('a change to security impact excludes a default even if the revision and choice were reused', () => {
  const original = item(1);
  const {eligible} = previewDefaults([ref(1)], [original]);
  assert.equal(eligible.length, 1);
  const protectedItem = item(1, {question: {...original.question, impact: 'security'}});
  assert.deepEqual(recheckDefaults(eligible, [protectedItem]), {
    eligible: [], skipped: [{id: key(1), reason: 'Individual review required'}],
  });
});
