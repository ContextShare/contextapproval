import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uncertainty, compareItems, previewDefaults, recheckDefaults } from '../src/index.mjs';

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
