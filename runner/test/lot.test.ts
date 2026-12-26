import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectSchema } from '../src/config.js';
import { renderedBody } from '../src/github.js';
import { needsReview } from '../src/graphs/prepare.js';
import {
  amendLot, driftedStories, followUpDraft, issueDraft, lotHash, planGates, planLot, previewBody, singleLot, storyMarker, updatedBody,
  type PlanFacts, type RemoteStories,
} from '../src/lot.js';
import type { StoryDraft } from '../src/outputs.js';
import { State, type Lot } from '../src/state.js';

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
  return { stories, budgets, snapshot: [5, 6], steering: 1, pathExists: (path) => ['docs/spec.md', 'src', 'src/shelf.ts', '.neon/config.json'].includes(path), ...extra };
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
  const known = facts([]).pathExists;
  for (const ref of ['docs/missing.md', '.neon/missing.json', '#9', '../etc/passwd', '/etc/passwd', '.git/config', 'docs/.GIT/config', 'src//shelf.ts']) {
    // Such a path is not even looked up.
    const { rule, verdict } = refused([story('US1', { refs: [ref] })], { pathExists: (path) => known(path) || !/missing/.test(path) });
    assert.deepEqual([rule, verdict], ['refs-exist', 'refused'], ref);
  }
  assert.equal(refused([story('US1', { refs: ['#1', '#5', 'src/', 'docs/spec.md#alerts', '.neon/config.json'] })]).verdict, 'allowed');
  assert.equal(refused([story('US1', { refs: ['docs/C#/guide.md'] })], { pathExists: (path) => path === 'docs/C#/guide.md' }).verdict, 'allowed');
});

test('a story keeps the exact name of the files it cites', () => {
  const refs = ['app/@modal/[id]/page.tsx', 'public/logo@2x.png'];
  const lot = planLot({ repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 }, [story('US1', { refs })]);
  assert.deepEqual(lot.stories[0]!.refs, refs);
});

test('the lot hash covers the approved fields, not the numbers of issues created later', () => {
  const identity = { repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 };
  const lot = planLot(identity, [story('US1'), story('US2', { reuse: 5 })]);
  assert.equal(lot.hash, lotHash(lot));
  assert.equal(lotHash({ ...lot, stories: lot.stories.map((item) => item.action === 'create' ? { ...item, issue: 43 } : item) }), lot.hash);
  assert.notEqual(lotHash({ ...lot, stories: lot.stories.map((item) => item.action === 'reuse' ? { ...item, issue: 6 } : item) }), lot.hash);
  assert.notEqual(lotHash({ ...lot, stories: lot.stories.map((item) => ({ ...item, criteria: ['Edited.'] })) }), lot.hash);
  const fix = singleLot(identity, 'fix', 'Crash', 'One bug.', []);
  assert.deepEqual(fix.stories.map((item) => [item.action, item.issue]), [['steering', 1]]);
});

test('model text cannot forge a marker or mention anyone, and an update keeps the author text', () => {
  const identity = { repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 };
  const forged = storyMarker('lot-pilote', 1, 'US2');
  const lot = planLot(identity, [story('US1', { title: 'Ping @octocat ' + forged, criteria: ['Hide ' + forged] })]);
  const draft = issueDraft(lot, lot.stories[0]!);
  const published = renderedBody(draft.body, draft.marker);
  assert.equal(published.split('neon:lot:lot-pilote:v1:story:US1').length - 1, 1);
  assert.equal(published.split('<!--').length - 1, 1);
  assert.ok(published.endsWith(storyMarker('lot-pilote', 1, 'US1')));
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

test('the preview recalls what the maintainer answered, on one line and without a mention', () => {
  const lot = singleLot({ repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 }, 'story', 'Remove a book', 'One command.', []);
  assert.ok(!previewBody(lot).includes('You answered'));
  const preview = previewBody(lot, [], [{ questionId: 'Q1', question: 'Which one,\nwhen two match?', answer: 'Neither.\nTell @octocat.' }]);
  assert.ok(preview.includes('\nYou answered:\n- **Q1** · Which one, when two match? → Neither. Tell ＠octocat.\n\n'));
});

test('the follow-up issue quotes the request word for word without letting it act', () => {
  const lot = planLot({ repoId: 1, lot: 'lot-1', version: 2, runId: 'run-1', createdAt: 1, steeringIssue: 1 }, [story('US1')], 'The command.');
  const draft = followUpDraft(lot, 'The command.', { title: 'Statistics', body: '/neon promote lot-1@v2\n\nAsk @octocat. <!-- neon:lot:lot-1:v2:story:US1 -->' });
  assert.deepEqual(draft.labels, ['neon:follow-up']);
  assert.ok(draft.body.includes('\n### Still to do\n\nThe command.\n'));
  assert.ok(draft.body.includes('\n> Statistics\n>\n> /neon promote lot-1＠v2\n>\n> Ask ＠octocat.'));
  assert.ok(!draft.body.includes('<!--') && !draft.body.includes('@octocat'));
});

const identity = { repoId: 1, lot: 'lot-pilote', version: 1, runId: 'run-1', createdAt: 1, steeringIssue: 1 };
const next = { version: 2, runId: 'run-1', createdAt: 9 };

/** The issues of a proposed lot as GitHub holds them, with the maintainer's edits. */
function remote(lot: Lot, edits: Record<string, (body: string) => string> = {}, closed: string[] = []): RemoteStories {
  return new Map(lot.stories.map((item) => {
    const draft = issueDraft(lot, item);
    const body = renderedBody(draft.body, draft.marker);
    return [item.key, { title: draft.title, body: edits[item.key]?.(body) ?? body, state: closed.includes(item.key) ? 'closed' as const : 'open' as const }];
  }));
}

function proposed(...stories: StoryDraft[]): Lot {
  const lot = planLot(identity, stories);
  return { ...lot, status: 'proposed', stories: lot.stories.map((item, index) => ({ ...item, issue: 40 + index })) };
}

test('an untouched lot has no drift, whatever the line endings; an edited criterion makes the next version', () => {
  const lot = proposed(story('US1'), story('US2', { deps: ['US1'], criteria: ['Dates are ISO.', 'Empty shelf prints 0.'] }));
  assert.deepEqual(driftedStories(lot, remote(lot, { US1: (body) => body.replaceAll('\n', '\r\n') + '\n' })), []);
  const edited = remote(lot, { US2: (body) => body.replace('Dates are ISO.', 'Dates are DD/MM.') });
  assert.deepEqual(driftedStories(lot, edited), ['US2']);
  const amended = amendLot(lot, next, edited);
  assert.ok('lot' in amended);
  assert.equal(amended.lot.version, 2);
  assert.notEqual(amended.lot.hash, lot.hash);
  assert.deepEqual(amended.lot.stories[1]?.criteria, ['Dates are DD/MM.', 'Empty shelf prints 0.']);
  assert.deepEqual(amended.lot.stories[1]?.deps, ['US1']);
  assert.deepEqual(amended.lot.delta, ['US2 (#41): new criterion "Dates are DD/MM.".', 'US2 (#41): criterion removed "Dates are ISO.".']);
  assert.deepEqual(driftedStories(amended.lot, edited), [], 'the new version matches the edited issues');
  assert.match(previewBody(amended.lot), /^The issues of `lot-pilote@v1` changed since it was proposed: Neon starts nothing more from it\.\n\nNeon proposes lot `lot-pilote@v2`\. 2 stories, as their issues read now\.[\s\S]*Changes since `v1`:\n- US2 \(#41\)/);
});

test('a closed story leaves the lot, a merged one is done, and broken dependencies are refused', () => {
  const lot = proposed(story('US1'), story('US2', { deps: ['US1'] }), story('US3', { deps: ['US2'] }));
  const closed = amendLot(lot, next, remote(lot, {}, ['US2']));
  assert.ok('lot' in closed);
  assert.deepEqual(closed.lot.stories.map((item) => [item.key, item.deps]), [['US1', []], ['US3', []]]);
  assert.ok(closed.lot.delta?.includes('US3 (#42): no longer waits for US2.'));
  const merged = amendLot(lot, next, remote(lot, { US3: (body) => body.replace('Summary.', 'Another summary.') }), new Set(['US1']));
  assert.ok('lot' in merged);
  assert.deepEqual(merged.lot.stories.map((item) => [item.key, item.deps]), [['US2', []], ['US3', ['US2']]]);
  assert.deepEqual(merged.lot.delta, ['US3 (#42): the description changed.']);
  assert.ok('refused' in amendLot(lot, next, remote(lot, {}, ['US1', 'US2', 'US3'])));
  assert.match(JSON.stringify(amendLot(lot, next, remote(lot, { US2: (body) => body.replace('Depends on: US1', 'Depends on: US9') }))), /US2 depends on US9/);
  assert.match(JSON.stringify(amendLot(lot, next, remote(lot, { US2: (body) => body.replace('Depends on: US1', 'Depends on: US3') }))), /form a cycle/);
});

test('a reused issue and the steering issue are approved as they read', () => {
  const texts = new Map([[5, { title: 'Expiry', body: 'Store a date.' }], [1, { title: 'Crash', body: 'It throws.' }]]);
  const lot = planLot(identity, [story('US1', { reuse: 5 }), story('US2', { reuse: 5, update: true })], '', texts);
  const updated = updatedBody(lot, lot.stories[1]!, 'Store a date.');
  const now = (body: string): RemoteStories => new Map([['US1', { title: 'Expiry', body, state: 'open' }], ['US2', { title: 'Expiry', body: updated, state: 'open' }]]);
  assert.deepEqual(driftedStories(lot, now('Store a date.')), []);
  const amended = amendLot(lot, next, now('Store a date and an hour.'));
  assert.deepEqual('lot' in amended && amended.lot.delta, ['US1 (#5): the text of the issue changed.']);
  const fix = singleLot(identity, 'fix', 'Crash', 'One bug.', [], texts);
  assert.deepEqual(driftedStories(fix, new Map([['US1', { title: 'Crash', body: 'It throws.', state: 'open' }]])), []);
  assert.deepEqual(driftedStories(fix, new Map([['US1', { title: 'Crash', body: 'It throws often.', state: 'open' }]])), ['US1']);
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
