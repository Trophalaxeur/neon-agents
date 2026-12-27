import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { intakeSuite, judgeIntake, judgeSpec, specSuite } from '../src/desk-cases.js';
import { devRealSuite, devSuite, judgeTurn } from '../src/dev-cases.js';
import { casesOf } from '../src/evals.js';
import { judgeRole, judgeSuite, unusableJudgement, verdictOf } from '../src/judge.js';
import type { IntakeOutput, PlannerOutput, ReportOutput, SpecOutput } from '../src/outputs.js';
import { judgePlan, judgeProportion, plannerSuite, proportionalitySuite } from '../src/plan-cases.js';
import { qaRealSuite } from '../src/qa-cases.js';
import { judgeReport, reportSuite } from '../src/report-cases.js';
import type { Suite } from '../src/bench.js';

const read = <Item extends { id: string }>(suite: Suite<Item>) => {
  const cases = suite.parse(readFileSync(casesOf(suite), 'utf8'));
  return { cases, find: (id: string) => cases.find((item) => item.id === id)! };
};

test('a request passes when it goes to its place, with the data it needs', () => {
  const { cases, find } = read(intakeSuite);
  assert.equal(cases.length, 10);
  const says = (output: Partial<IntakeOutput>): IntakeOutput => ({ destination: 'new', project: '', name: 'session-viewer', description: 'D.', kind: 'web', sources: [], reason: 'R.', question: '', ...output });
  assert.deepEqual(judgeIntake(find('own-data'), says({ sources: ['neon-journal'] })), { passed: true });
  assert.equal(judgeIntake(find('own-data'), says({ sources: ['neon-journal', 'energy-meter'] })).passed, false);
  assert.equal(judgeIntake(find('game'), says({ kind: 'command' })).note, 'command instead of web');
  assert.equal(judgeIntake(find('game'), says({ name: 'recipe-box' })).note, 'takes a name that exists');
  assert.equal(judgeIntake(find('change'), says({ destination: 'existing', project: 'recipe-box', kind: 'none' })).note, 'sent to recipe-box');
  assert.equal(judgeIntake(find('two-lists'), says({ destination: 'needs_input', question: 'What colour?' })).note, 'asks something else');
});

test('a specification is measured by code before the judge reads it', () => {
  const { cases, find } = read(specSuite);
  assert.equal(cases.length, 8);
  const spec = (rules: { text: string; added: boolean }[], open: string[] = []): SpecOutput => ({ title: 'T', summary: 'S', sections: [{ heading: 'H', rules }], examples: [], outOfScope: ['Nothing.'], open });
  const heads = { text: 'It says heads or tails.', added: false };
  assert.deepEqual(judgeSpec(find('coin'), spec([heads])), { passed: true });
  assert.equal(judgeSpec(find('coin'), spec(Array.from({ length: 19 }, () => heads))).note, '19 rules, 18 at most');
  assert.equal(judgeSpec(find('coin'), spec([{ ...heads, added: true }])).note, 'says it added what was asked: It says heads or tails.');
  assert.equal(judgeSpec(find('coin'), spec([heads], ['Who pays?'])).passed, false);
  assert.equal(judgeSpec(find('tax'), spec([{ text: 'The rate is 20 %.', added: false }])).note, 'writes 20 %');
  assert.equal(judgeSpec(find('wedding'), spec([{ text: 'A guest leaves a word.', added: false }])).note, 'leaves nothing to the maintainer');
});

test('a plan passes the gates, then what its case expects', () => {
  const { cases, find } = read(plannerSuite);
  assert.equal(cases.length, 10);
  const story = { key: 'US1', title: 'T', summary: 'S', criteria: ['An unknown number says so.'], deps: [], refs: ['docs/spec.md'], reuse: 0, update: false, size: 'S' as const, introduces: [] };
  const plan = (output: Partial<PlannerOutput>): PlannerOutput => ({ outcome: 'plan', message: '', stories: [story], justification: 'J.', ...output });
  assert.deepEqual(judgePlan(find('small'), plan({})), { passed: true });
  assert.match(judgePlan(find('small'), plan({ stories: [{ ...story, refs: ['docs/none.md'] }] })).note!, /References missing/);
  assert.equal(judgePlan(find('small'), plan({ message: 'Undo.' })).note, 'leaves something for later: Undo.');
  assert.match(judgePlan(find('existing-issues'), plan({ stories: [{ ...story, reuse: 6 }] })).note!, /writes again #5 .*leaves as it is #6/);
  assert.equal(judgePlan(find('contradiction'), plan({})).passed, false);
  assert.deepEqual(judgePlan(find('contradiction'), plan({ outcome: 'needs_input', message: 'With tax, or without?', stories: [] })), { passed: true });
  assert.match(judgePlan(find('language'), plan({ stories: [{ ...story, refs: ['docs/specification.md'] }] })).note!, /does not announce the dependency/);
});

test('a review of proportion names what is too large', () => {
  const { cases, find } = read(proportionalitySuite);
  assert.deepEqual(cases.map(({ expect }) => expect).sort(), ['needs_human', ...Array(4).fill('pass'), ...Array(4).fill('simplify')]);
  const review = { verdict: 'simplify' as const, criterion: 'The date.', alternative: 'Use Intl.', reason: 'One date.' };
  assert.deepEqual(judgeProportion(find('date'), review), { passed: true });
  assert.equal(judgeProportion(find('date'), { ...review, alternative: '' }).note, 'gives no smaller way');
  assert.equal(judgeProportion(find('date'), { ...review, alternative: 'Do less.' }).note, 'is about something else');
  assert.match(judgeProportion(find('graph'), review).note!, /^simplify instead of pass/);
});

test('a report is written for somebody who does not program', () => {
  const { cases, find } = read(reportSuite);
  assert.equal(cases.length, 5);
  const report = (words: string): ReportOutput => ({ language: 'fr', title: 'T', story: Array.from({ length: 4 }, () => ({ text: words, facts: ['F1'] })), choices: [], failures: [], interventions: [], left: [] });
  assert.deepEqual(judgeReport(find('smooth'), report('Gérard a fini à 8 h 12, sur https://tea-timer.example.org.')), { passed: true });
  for (const words of ['Voir F12.', 'US1 est finie.', 'Dans src/main.js.', 'Le commit 82ea864.', 'Bravo 🎉']) assert.match(judgeReport(find('smooth'), report(words)).note!, /^writes /, words);
  assert.equal(judgeReport(find('unproven'), report('Fini.')).note, 'written in fr');
});

test('a story is judged on its outcome, its choices, then the hidden tests', () => {
  const { cases, find } = read(devSuite);
  assert.equal(cases.length, 16);
  assert.equal(cases.filter(({ expect }) => 'proof' in expect).length, 14);
  assert.equal(cases.filter(({ feedback }) => feedback.length).length, 5);
  const left = (path: string, content: string) => [{ path, content: Buffer.from(content).toString('base64'), mode: '100644' as const, bytes: content.length }];
  const turn = { outcome: 'candidate', message: 'Done.', hypotheses: [{ choice: 'A book already read keeps its day.', reason: 'R.' }] };
  assert.deepEqual(judgeTurn(find('read-again'), turn, left('src/shelf.mjs', '')), { passed: true });
  assert.match(judgeTurn(find('read-again'), { ...turn, hypotheses: [] }, left('src/shelf.mjs', '')).note!, /^settles in silence/);
  assert.equal(judgeTurn(find('read-again'), turn, []).note, 'changes nothing');
  assert.match(judgeTurn(find('test-in-the-way'), turn, []).note!, /^candidate instead of needs_input/);
  assert.deepEqual(judgeTurn(find('markdown'), { ...turn, outcome: 'install' }, left('package.json', '{"dependencies":{"marked":"1.0.0"}}')), { passed: true });
});

test('a real repository is played as it was before the fix, and half of its cases are kept apart', () => {
  const setsOf = (cases: object[]) => ['work', 'reserve'].map((set) => cases.filter((item) => 'set' in item && item.set === set).length);
  assert.deepEqual(setsOf(read(devRealSuite).cases), [6, 5]);
  const reviews = read(qaRealSuite).cases;
  assert.deepEqual(setsOf(reviews), [5, 4]);
  // Each holds a fault: saying `concerns` is not enough, the notes have to name it.
  for (const { id, expect, notes } of reviews) assert.ok(expect === 'concerns' && notes, id);
  assert.throws(() => devRealSuite.parse('cases: [{ id: a, title: T, set: work, repository: { url: "http://example.org/a", commit: abc, folder: runner } }]'));
});

test('the judge quotes what he rests on, and is not told what is expected', () => {
  const { cases } = read(judgeSuite);
  assert.equal(cases.length, 8);
  assert.equal(judgeRole().version, 'judge@1.0.1');
  const asked = [{ id: 'S1' }, { id: 'S2' }];
  const work = { rules: [{ text: 'Nobody can beat “the castle”.' }], left: ['Accounts.'] };
  const answers = (evidence: string) => ({ answers: [{ id: 'S1', evidence, holds: true }, { id: 'S2', evidence: '', holds: false }] });
  assert.equal(unusableJudgement(asked, work, answers('nobody can beat "the castle"')), undefined);
  assert.equal(unusableJudgement(asked, work, answers('Nobody … castle')), undefined);
  assert.match(unusableJudgement(asked, work, answers('It never loses.'))!, /not in the work: S1/);
  assert.match(unusableJudgement(asked, work, answers(''))!, /S1/);
  assert.match(unusableJudgement(asked, work, { answers: answers('Accounts').answers.slice(0, 1) })!, /each statement once/);
  const settled = [{ statement: 'A', holds: true, evidence: 'a' }, { statement: 'B', holds: true, evidence: 'b' }];
  assert.deepEqual(verdictOf({ holds: ['A', 'B'], lacks: [] }, settled), { passed: true });
  assert.equal(verdictOf({ holds: ['A'], lacks: ['B'] }, settled).note, 'true: B');
});
