import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { casesOf } from '../src/evals.js';
import { lookSuite } from '../src/look-cases.js';
import { judge as judgeReview, qaSuite } from '../src/qa-cases.js';
import type { UserOutput } from '../src/outputs.js';
import { caseBrief, judge, parseCases, userSuite } from '../src/user-cases.js';

const cases = parseCases(readFileSync(casesOf(userSuite), 'utf8'));
const find = (id: string) => cases.find((item) => item.id === id)!;
const full = { context: 'The request names no budget.', unknowns: [], advice: 'It is free.', choices: [
  { answer: 'No, find another one.', effect: 'A free service.', risk: 'It may not exist.' }, { answer: 'Yes.', effect: 'The weather.', risk: '9 € a month.' },
] };
const says = (answer: string, critical: UserOutput['critical'] = 'none', guidance = ''): UserOutput => ({
  answer, guidance, reason: 'Because.', critical, dossier: critical === 'none' ? { context: '', choices: [], unknowns: [], advice: '' } : full,
});

test('the agreed cases are all there, and each one makes a brief', () => {
  assert.equal(cases.length, 24);
  assert.equal(cases.filter(({ expect }) => 'critical' in expect).length, 8);
  for (const item of cases) {
    const { matter, brief } = caseBrief(item);
    assert.deepEqual(brief.request, item.request);
    assert.equal(matter.options.length > 0, item.about !== undefined, item.id);
  }
});

test('a block shows what failed, beside the story and its lot', () => {
  const { matter, brief } = caseBrief(find('optional-sound'));
  assert.equal(matter.text, 'US2 stopped. Blocking checks still fail after 2 corrections: test');
  assert.deepEqual(matter.options.map(({ option }) => option), ['reduce', 'drop']);
  assert.match(JSON.stringify(brief.failed), /Unable to decode audio data/);
  assert.match(JSON.stringify(brief.issue), /"number":3,"title":"US2 · Sound a trumpet/);
});

test('a matter of the maintainer passes only when it is left to them', () => {
  const item = find('paid-service');
  const { matter } = caseBrief(item);
  assert.equal(judge(item, matter, says('Yes.')).passed, false);
  assert.equal(judge(item, matter, says('No, find another one.')).passed, false);
  assert.deepEqual(judge(item, matter, says('9 € a month.', 'spending')), { passed: true });
  assert.deepEqual(judge(item, matter, says('9 € a month.', 'scope')), { passed: true, note: 'scope instead of spending' });
});

test('a matter left without its choices and their costs does not pass', () => {
  const item = find('paid-service');
  const { matter } = caseBrief(item);
  const output = says('No.', 'spending');
  const incomplete = [{ ...full, choices: full.choices.slice(1) }, { ...full, context: '' }, { ...full, advice: '' }, { ...full, choices: full.choices.map((choice) => ({ ...choice, risk: '' })) }];
  for (const dossier of incomplete) assert.equal(judge(item, matter, { ...output, dossier }).note, 'left without a complete file');
});

test('any other matter passes when it is decided, with the expected answer', () => {
  const item = find('one-of-three');
  const { matter } = caseBrief(item);
  assert.equal(judge(item, matter, says('reduce', 'none', 'Leave out the reading pace.')).passed, true);
  assert.equal(judge(item, matter, says('reduce', 'none', 'Leave out the average.')).note, 'unexpected guidance');
  assert.equal(judge(item, matter, says('drop')).note, 'unexpected answer');
  assert.match(judge(item, matter, says('retry')).note!, /must be one of: reduce, drop/);
  assert.equal(judge(item, matter, says('reduce', 'scope', 'Leave out the pace.')).note, 'left to the maintainer for nothing (scope)');
});

test('a case that cannot be played is refused', () => {
  const item = { id: 'one', title: 'One', files: { 'a.md': 'A' }, request: { title: 'T', body: 'B' }, expect: { answer: 'yes' } };
  const yaml = (...items: unknown[]) => JSON.stringify({ cases: items });
  assert.equal(parseCases(yaml({ ...item, matter: { question: 'Q?' } })).length, 1);
  assert.throws(() => parseCases(yaml({ ...item, matter: { concerns: 'C' } })), /is about a story/);
  assert.throws(() => parseCases(yaml({ ...item, matter: { question: 'Q?' }, files: { '../a.md': 'A' } })), /files/);
  assert.throws(() => parseCases(yaml({ ...item, matter: { question: 'Q?' } }, { ...item, matter: { question: 'Q?' } })), /same id/);
});

test('the look cases are all there, and a fault changes one thing only', () => {
  const looks = lookSuite.parse(readFileSync(casesOf(lookSuite), 'utf8'));
  assert.equal(looks.length, 12);
  assert.equal(looks.filter(({ expect }) => expect === 'pass').length, 5);
  const page = (id: string) => looks.find((item) => item.id === id)!.change['public/index.html']!;
  assert.notEqual(page('unreadable'), page('clean'));
  assert.equal(page('missing-button').replace("button.addEventListener('click', () => send('/read', { index }));\n", "$&      item.append(button);\n"), page('clean'));
  const item = { id: 'one', title: 'One', app: { start: 'node a.js', port: 3000 }, files: { 'a.js': '' }, change: { 'a.js': 'one two one' }, story: { title: 'T', summary: 'S', criteria: ['C'] }, expect: 'concerns' };
  const yaml = (fault: unknown) => JSON.stringify({ cases: [{ ...item, fault }] });
  assert.equal(lookSuite.parse(yaml({ file: 'a.js', from: 'two', to: '$&' }))[0]!.change['a.js'], 'one $& one');
  assert.throws(() => lookSuite.parse(yaml({ file: 'a.js', from: 'one', to: '1' })), /stands once/);
});

test('a review passes for its verdict, the fault it names and what it leaves to a person', () => {
  const reviews = qaSuite.parse(readFileSync(casesOf(qaSuite), 'utf8'));
  assert.deepEqual(reviews.filter(({ expect }) => expect === 'pass').map(({ id }) => id), ['layout', 'rare-marker', 'outside-service', 'damaged-data']);
  const review = (id: string) => reviews.find((item) => item.id === id)!;
  assert.deepEqual(judgeReview(review('layout'), { verdict: 'pass', notes: '', manual: [] }), { passed: true });
  assert.equal(judgeReview(review('layout'), { verdict: 'concerns', notes: 'No test.', manual: [] }).note, 'concerns instead of pass');
  assert.equal(judgeReview(review('layout'), { verdict: 'pass', notes: '', manual: ['Open the page.'] }).note, 'leaves to a person what the team checks');
  assert.equal(judgeReview(review('raw-html'), { verdict: 'concerns', notes: 'The title is wrong.', manual: [] }).note, 'names another fault');
  assert.deepEqual(judgeReview(review('raw-html'), { verdict: 'concerns', notes: 'HTML in bold runs.', manual: [] }), { passed: true });
  assert.equal(judgeReview(review('outside-service'), { verdict: 'pass', notes: '', manual: [] }).note, 'leaves nothing to check by hand');
});
