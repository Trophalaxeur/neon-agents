import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  approvalGate, decisionGate, lotStartGate, mergeGate, openHumanItems, promotionGate, recoveryOf, redIntegrationBreaker, steeringGate, unattendedGate, type MergeFacts,
} from '../src/guards.js';
import type { Decision, Lot, Run } from '../src/state.js';
import { parseCommand } from '../src/workflow.js';

const at = Date.parse('2027-01-04T08:00:00Z');
const head = 'c'.repeat(40);
const integration = 'd'.repeat(40);

const run = (fields: Partial<Run> = {}): Run => ({
  runId: 'run-1', repoId: 42, issueNumber: 1, profile: 'story', stage: 'story', status: 'running', baseRef: 'neon/integration',
  branch: 'neon/lot-pilote/v1-us1', brief: { title: 'Statistics', body: '' }, createdAt: at, updatedAt: at, ...fields,
});
const lot = (fields: Partial<Lot> = {}): Lot => ({
  repoId: 42, lot: 'lot-pilote', version: 1, runId: 'run-prepare', status: 'proposed', hash: 'h', createdAt: at, steeringIssue: 1,
  route: 'prepare-backlog', stories: [], ...fields,
});

test('lot commands are read on the first line only, and nothing else is one', () => {
  assert.deepEqual(parseCommand('/neon execute lot-pilote@v2\nThanks!'), { command: 'execute', lot: 'lot-pilote', version: 2 });
  assert.deepEqual(parseCommand('/neon resume'), { command: 'resume' });
  assert.deepEqual(parseCommand('/neon calibration off'), { command: 'calibration', calibration: 'off' });
  assert.deepEqual(parseCommand('/neon promote ' + head), { command: 'promote', commit: head });
  assert.deepEqual(parseCommand('/neon promote lot-pilote@v1'), { command: 'promote', lot: 'lot-pilote', version: 1 });
  assert.deepEqual(parseCommand('/neon answer D3 keep'), { command: 'answer', questionId: 'D3', answer: 'keep' });
  assert.deepEqual(parseCommand('/neon change Round it.\r\n- to the page'), { command: 'change', change: 'Round it.\n- to the page' });
  assert.deepEqual(parseCommand('/neon change\nRound it.'), { command: 'change', change: 'Round it.' });
  assert.deepEqual(parseCommand('/neon answer Q1 ISO dates\nplease'), { command: 'answer', questionId: 'Q1', answer: 'ISO dates\nplease' });
  for (const body of ['/neon execute lot-pilote', '/neon execute lot-pilote@v0', '/neon execute Lot@v1', '/neon execute lot-pilote@v1 now',
    '> /neon execute lot-pilote@v1', ' /neon resume', 'Hi\n/neon resume', '/neon calibration', '/neon answer D3', '/neon answer D3 keep it',
    '/neon promote', '/neon promote main', '/neon promote lot-pilote', '/neon promote lot-pilote@v1 now', '/neon promote ' + head.slice(0, 12), '/neon promote ' + head + ' now', '/neon change', '/neon change \n ', '/neon changes all', '/neon change ' + 'x'.repeat(4001)]) {
    assert.equal(parseCommand(body), undefined, body);
  }
});

test('only the latest proposed version of the steered lot can be approved, once', () => {
  const found = lot();
  const facts = { steeringLot: 'lot-pilote', lot: 'lot-pilote', version: 1, found, latest: found, active: run({ runId: 'run-prepare' }), profiles: ['prepare-backlog'] };
  assert.equal(approvalGate(facts).verdict, 'allowed');
  const refused = (change: Partial<typeof facts>) => {
    const gate = approvalGate({ ...facts, ...change });
    return [gate.rule, gate.verdict];
  };
  assert.deepEqual(refused({ lot: 'lot-other' }), ['lot-known', 'refused']);
  assert.deepEqual(refused({ found: undefined as never }), ['lot-known', 'refused']);
  assert.deepEqual(refused({ latest: lot({ version: 2 }) }), ['lot-version', 'refused']);
  assert.deepEqual(refused({ found: lot({ status: 'approved' }) }), ['one-admission', 'refused']);
  assert.deepEqual(refused({ found: lot({ status: 'stale' }) }), ['lot-version', 'refused']);
  assert.deepEqual(refused({ profiles: ['fix'] }), ['profile', 'refused']);
  assert.deepEqual(refused({ found: lot({ status: 'proposing' }) }), ['lot-published', 'deferred']);
  assert.deepEqual(refused({ active: run({ runId: 'run-other' }) }), ['one-run-per-issue', 'refused']);
});

test('lot commands need a steering issue, and a lot in progress holds the next one', () => {
  assert.equal(steeringGate(undefined).verdict, 'refused');
  assert.equal(steeringGate({ lot: 'lot-pilote' }).verdict, 'allowed');
  const issue = { number: 1, state: 'open', body: '', title: 'Statistics', isPullRequest: false, url: '' } as const;
  assert.equal(lotStartGate(1, undefined, [], issue).verdict, 'allowed');
  assert.deepEqual([lotStartGate(1, undefined, [lot({ status: 'approved' })], issue)].map(({ rule, verdict }) => [rule, verdict]), [['lot-in-progress', 'refused']]);
});

test('a decision takes one of its options, once, from a comment written after it', () => {
  const open: Decision = { runId: 'run-1', repoId: 42, issueNumber: 1, decisionId: 'D1', text: 'Larger than its need', options: ['keep', 'simplify'], createdAt: at };
  assert.equal(decisionGate(open, 'D1', 'keep', at + 1).verdict, 'allowed');
  assert.equal(decisionGate(open, 'D1', 'maybe', at + 1).rule, 'decision-option');
  assert.equal(decisionGate(open, 'D1', 'keep', at - 1).rule, 'decision-id');
  assert.equal(decisionGate(undefined, 'D2', 'keep', at + 1).rule, 'decision-id');
  assert.equal(decisionGate({ ...open, option: 'keep' }, 'D1', 'simplify', at + 1).rule, 'decision-open');
});

test('Neon merges only the verified head on an unmoved branch with nothing left to a human', () => {
  const facts: MergeFacts = {
    verifiedSha: head, headSha: head, checkedAgainst: integration, integrationHead: integration, issuesOpen: true, pendingDecisions: [], humanItems: 0,
  };
  assert.equal(mergeGate(facts).verdict, 'allowed');
  const judged = (change: Partial<MergeFacts>) => {
    const gate = mergeGate({ ...facts, ...change });
    return [gate.rule, gate.verdict];
  };
  assert.deepEqual(judged({ headSha: 'e'.repeat(40) }), ['verified-sha', 'refused']);
  assert.deepEqual(judged({ verifiedSha: undefined }), ['verified-sha', 'refused']);
  assert.deepEqual(judged({ integrationHead: 'e'.repeat(40) }), ['base-unmoved', 'refused']);
  assert.deepEqual(judged({ issuesOpen: false }), ['open-issue', 'refused']);
  assert.deepEqual(judged({ pendingDecisions: ['D1'] }), ['decision-pending', 'deferred']);
  assert.deepEqual(judged({ humanItems: 1 }), ['human-item', 'deferred']);
  assert.deepEqual(judged({ calibration: { merged: 0, limit: 3 } }), ['calibration', 'deferred']);
  // A state that must change is told before a wait: the maintainer would otherwise answer for nothing.
  assert.deepEqual(judged({ headSha: 'e'.repeat(40), pendingDecisions: ['D1'] }), ['verified-sha', 'refused']);
});

test('an unchecked human item is a task line that starts with the person mark', () => {
  assert.equal(openHumanItems('- [ ] 👤 Check on my shelf\n  * [ ]👤 And at work\n- [x] 👤 Done\n- [ ] Not for a human\nSee 👤'), 2);
});

test('a story blocked by a red integration branch trips the breaker until Neon is resumed', () => {
  const blocked = run({ status: 'blocked', baseRed: true, updatedAt: at + 10 });
  assert.equal(redIntegrationBreaker([blocked], at).verdict, 'refused');
  assert.equal(redIntegrationBreaker([blocked], at + 10).verdict, 'allowed');
  assert.equal(redIntegrationBreaker([run({ status: 'blocked', updatedAt: at + 10 })], at).verdict, 'allowed');
});

test('a promotion only moves the base forward, to a commit of the integration branch', () => {
  const facts = { name: '`lot-pilote@v1`', baseRef: 'main', onIntegration: true, onBase: false, forward: true };
  const judged = (change: Partial<typeof facts>) => {
    const gate = promotionGate({ ...facts, ...change });
    return [gate.rule, gate.verdict];
  };
  assert.deepEqual(judged({}), ['fast-forward', 'allowed']);
  assert.deepEqual(judged({ onIntegration: false }), ['on-integration', 'refused']);
  assert.deepEqual(judged({ onBase: true }), ['already-promoted', 'refused']);
  assert.deepEqual(judged({ forward: false }), ['fast-forward', 'refused']);
});

test('an autonomous project starts a lot by itself within the limits of one request, and never a story kept for the maintainer', () => {
  const facts = { lot: 'lot-1@v1', humanStops: [], lots: 3, stories: 9, budgets: { lotsPerInstruction: 3, storiesPerInstruction: 9 } };
  assert.equal(unattendedGate(facts).verdict, 'allowed');
  for (const [change, rule] of [
    [{ humanStops: ['US2'] }, 'human-stop'], [{ lots: 4 }, 'lots-per-instruction'], [{ stories: 10 }, 'stories-per-instruction'],
    [{ lots: 4, stories: 10, humanStops: ['US2'] }, 'human-stop'],
  ] as const) {
    const decision = unattendedGate({ ...facts, ...change, humanStops: [...('humanStops' in change ? change.humanStops : [])] });
    assert.deepEqual([decision.verdict, decision.rule], ['deferred', rule]);
  }
});

test('a blocked run is tried once more, then its story goes to the user role, and what only the maintainer can fix goes to neither', () => {
  const story = { key: 'US1', lot: 'lot-1', version: 1 } as unknown as NonNullable<Run['story']>;
  const blocked = (recovered: Run['recovered'], fields: Partial<Run> = {}) => run({ status: 'blocked', story, recovered, ...fields });
  assert.equal(recoveryOf(blocked([]), 'story'), 'retry');
  assert.equal(recoveryOf(blocked(['retry']), 'story'), 'user');
  assert.equal(recoveryOf(blocked(['retry']), 'merge-conflict'), 'conflict');
  assert.equal(recoveryOf(blocked(['retry', 'conflict']), 'merge-conflict'), 'user');
  // Nothing to reduce or drop: a failure of the machinery, or a preparation without a story.
  assert.equal(recoveryOf(blocked(['retry']), 'push'), undefined);
  assert.equal(recoveryOf(blocked(['retry'], { story: undefined }), 'story'), undefined);
  assert.equal(recoveryOf(blocked([], { baseRed: true }), 'story'), undefined);
  for (const rule of ['pr-closed', 'budget', 'merge-proof']) assert.equal(recoveryOf(blocked([]), rule), undefined, rule);
});
