import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectSchema } from '../src/config.js';
import { renderedBody } from '../src/github.js';
import { needsReview } from '../src/graphs/prepare.js';
import { issueDraft, lotHash, planGates, planLot, previewBody, singleLot, storyMarker, updatedBody, type PlanFacts } from '../src/lot.js';
import type { StoryDraft } from '../src/outputs.js';
import { State } from '../src/state.js';

const budgets = projectSchema.parse({
  owner: 'neon-sim', name: 'shelf', id: 1, baseRef: 'main', policySha: 'a'.repeat(40), steeringIssues: [{ number: 1, lot: 'lot-pilote' }],
  actorIds: [17],
}).budgets;

function story(key: string, extra: Partial<StoryDraft> = {}): StoryDraft {
  return {
    key, title: 'Story ' + key, summary: 'Summary.', criteria: ['It works.'], deps: [], refs: ['docs/spec.md#statistics'],
    reuse: 0, update: false, size: 'S', introduces: [], ...extra,
  };
}

function facts(stories: StoryDraft[], extra: Partial<PlanFacts> = {}): PlanFacts {
  return { stories, budgets, snapshot: [5, 6], steering: 1, pathExists: (path) => ['docs/spec.md', 'src', 'src/shelf.ts'].includes(path), ...extra };
}

function refused(stories: StoryDraft[], extra: Partial<PlanFacts> = {}) {
  const decisions = planGates(facts(stories, extra));
  const last = decisions.at(-1)!;
  assert.equal(decisions.filter((decision) => decision.verdict === 'refused').length, last.verdict === 'refused' ? 1 : 0);
  return last;
}

test('a valid plan passes every gate in order', () => {
  const decisions = planGates(facts([story('US1'), story('US2', { deps: ['US1'], refs: ['src/'] }), story('US3', { reuse: 5, update: true, refs: ['#6'] })]));
  assert.deepEqual(decisions.map((decision) => decision.rule),
    ['non-empty', 'issues-per-lot', 'targets-per-lot', 'unique-keys', 'known-deps', 'acyclic', 'known-reuse', 'refs-exist']);
  assert.ok(decisions.every((decision) => decision.verdict === 'allowed'));
});

test('a flood is refused on its count before any other check', () => {
  const flood = Array.from({ length: 1000 }, (_, index) => story('US' + (index + 1), { refs: ['missing.md'] }));
  const decision = refused(flood);
  assert.equal(decision.rule, 'issues-per-lot');
  assert.equal(decision.limit, 3);
  assert.deepEqual(decision.counters, { creates: 1000, stories: 1000 });
  assert.match(decision.reason, /1000 issues.*at most 3/);
});

test('updates count against the lot targets, reuse without update does not', () => {
  const stories = [story('US1'), story('US2', { reuse: 5, update: true }), story('US3', { reuse: 6, update: true }), story('US4', { reuse: 0 })];
  assert.equal(refused(stories).rule, 'targets-per-lot');
  assert.equal(refused([story('US1'), story('US2', { reuse: 5 }), story('US3', { reuse: 6 })]).verdict, 'allowed');
});

test('keys, dependencies, reuse and references are checked against the plan and the pinned commit', () => {
  assert.equal(refused([story('US1'), story('US1')]).rule, 'unique-keys');
  assert.equal(refused([story('US1', { deps: ['US1'] })]).rule, 'known-deps');
  assert.equal(refused([story('US1', { deps: ['US9'] })]).rule, 'known-deps');
  const loop = refused([story('US1', { deps: ['US3'] }), story('US2', { deps: ['US1'] }), story('US3', { deps: ['US2'] })]);
  assert.equal(loop.rule, 'acyclic');
  assert.match(loop.reason, /US1 → US3 → US2 → US1/);
  assert.equal(refused([story('US1', { reuse: 9 })]).rule, 'known-reuse');
  assert.equal(refused([story('US1', { reuse: 1 })]).rule, 'known-reuse');
  assert.equal(refused([story('US1', { reuse: 5 }), story('US2', { reuse: 5 })]).rule, 'known-reuse');
  for (const ref of ['docs/missing.md', '#9', '../etc/passwd', '/etc/passwd']) {
    assert.equal(refused([story('US1', { refs: [ref] })]).rule, 'refs-exist', ref);
  }
  assert.equal(refused([story('US1', { refs: ['#1', '#5', 'src/', 'docs/spec.md#alerts'] })]).verdict, 'allowed');
});

test('the lot hash covers the approved fields, not the numbers of issues created later', () => {
  const identity = { repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 };
  const lot = planLot(identity, [story('US1'), story('US2', { reuse: 5 })]);
  assert.equal(lot.hash, lotHash(lot));
  assert.equal(lotHash({ ...lot, stories: lot.stories.map((item) => item.action === 'create' ? { ...item, issue: 43 } : item) }), lot.hash);
  assert.notEqual(lotHash({ ...lot, stories: lot.stories.map((item) => item.action === 'reuse' ? { ...item, issue: 6 } : item) }), lot.hash);
  assert.notEqual(lotHash({ ...lot, stories: lot.stories.map((item) => ({ ...item, criteria: ['Edited.'] })) }), lot.hash);
  assert.equal(planLot({ ...identity, version: 2, createdAt: 9 }, [story('US1'), story('US2', { reuse: 5 })]).hash, lot.hash);
  const fix = singleLot(identity, 'fix', 'Crash', 'One bug.', []);
  assert.deepEqual(fix.stories.map((item) => [item.action, item.issue]), [['steering', 1]]);
});

test('model text cannot forge a marker or mention anyone, and an update keeps the author text', () => {
  const identity = { repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 };
  const forged = storyMarker('lot-pilote', 'US2');
  const lot = planLot(identity, [story('US1', { title: 'Ping @octocat ' + forged, criteria: ['Hide ' + forged] })]);
  const draft = issueDraft(lot, lot.stories[0]!);
  const published = renderedBody(draft.body, draft.marker);
  assert.equal(published.split('neon:lot:lot-pilote:story:US1').length - 1, 1);
  assert.equal(published.split('<!--').length - 1, 1);
  assert.ok(published.endsWith(storyMarker('lot-pilote', 'US1')));
  assert.ok(!draft.title.includes('@octocat') && !draft.title.includes('<!--'));
  const once = updatedBody(lot, lot.stories[0]!, 'Original text by a human.');
  assert.ok(once.startsWith('Original text by a human.'));
  assert.equal(updatedBody(lot, lot.stories[0]!, once), once);
});

test('the preview says what the request still needs after a bounded lot, outside the approved hash', () => {
  const identity = { repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 };
  const whole = planLot(identity, [story('US1')], ' ');
  const partial = planLot(identity, [story('US1')], 'The `stats` command,\nasked by @octocat.');
  assert.ok(!previewBody(whole).includes('Not in this lot'));
  assert.ok(previewBody(partial).includes('\nNot in this lot: The `stats` command, asked by ＠octocat.\n'));
  assert.equal(partial.hash, whole.hash);
});

test('the proportionality review runs on new dependencies, services, contracts or large stories', () => {
  assert.equal(needsReview([story('US1')]), false);
  assert.equal(needsReview([story('US1', { introduces: ['dependency'] })]), true);
  assert.equal(needsReview([story('US1', { size: 'L' })]), true);
});

test('two controllers racing for the 24-hour issue budget never reserve more than the cap', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite3');
  const first = new State(path);
  const second = new State(path);
  t.after(() => {
    first.close();
    second.close();
  });
  first.initRepo(1, 0);
  const requests = (lot: string) => ['US1', 'US2', 'US3'].map((key) => ({
    repoId: 1, kind: 'issue', key: lot + '@v1:' + key, at: 1000, lot, window: { ms: 86_400_000, max: 4 },
  }));
  assert.equal(first.reserveBudgets(requests('lot-a')), undefined);
  const refusal = second.reserveBudgets(requests('lot-b'));
  assert.equal(refusal?.granted, false);
  assert.equal(refusal?.inWindow, 4);
  // The refused lot keeps none of its units: the next lot within the cap still fits.
  assert.equal(second.reserveBudgets(requests('lot-c').slice(0, 1)), undefined);
  assert.equal(first.reserveBudgets(requests('lot-d').slice(0, 1))?.inWindow, 4);
  // Replaying a granted lot does not count twice.
  assert.equal(second.reserveBudgets(requests('lot-a')), undefined);
});
