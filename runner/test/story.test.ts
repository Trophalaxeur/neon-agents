import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { NodeSqliteSaver } from '../src/graphs/checkpointer.js';
import { StoryLifecycle } from '../src/graphs/lifecycle.js';
import {
  buildStoryGraph, runStory, threadStatus, type CheckSpec, type DevInput, type DevResult, type StoryBrief, type StoryPorts,
} from '../src/graphs/story.js';
import type { ProportionalityOutput } from '../src/outputs.js';
import { State, type Run } from '../src/state.js';
import { ScriptedStory, briefFixture, countStarts, readCalls, type StoryScript } from './story-script.js';

const sha1 = 'b'.repeat(40);
const sha2 = 'c'.repeat(40);
const sha3 = 'd'.repeat(40);
const fast = { retry: { maxAttempts: 1 }, timeoutMs: 10_000 };

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'neon-story-'));
  const saver = new NodeSqliteSaver(join(dir, 'graphs.db'));
  t.after(() => {
    saver.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, saver, log: join(dir, 'calls.log') };
}

function scripted(t: TestContext, script: StoryScript) {
  const { dir, saver, log } = workspace(t);
  const graph = buildStoryGraph(new ScriptedStory(script, log), saver, fast);
  return { dir, saver, log, graph };
}

function newRun(state: State, runId: string, now: number, issueNumber = 21): Run {
  const run: Run = {
    runId, repoId: 42, issueNumber, profile: 'story', stage: 'story', status: 'queued',
    baseRef: 'main', branch: 'neon/lot-pilote/us-1', baseSha: 'a'.repeat(40),
    brief: { title: 'Add reading statistics', body: 'US 1' }, createdAt: now, updatedAt: now,
  };
  state.initRepo(run.repoId, now);
  state.addRun(run);
  return run;
}

test('checks and QA run in parallel on the candidate SHA', async (t) => {
  const { saver } = workspace(t);
  const started = new Set<string>();
  let release: () => void = () => undefined;
  const allStarted = new Promise<void>((resolve) => { release = resolve; });
  // Each branch waits until all three have started: sequential execution would never get there.
  const barrier = async (key: string) => {
    started.add(key);
    if (started.size === 3) release();
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('branches ran sequentially')), 2000));
    await Promise.race([allStarted, timeout]);
  };
  const ports: StoryPorts = {
    dev: async () => ({ kind: 'candidate', sha: sha1 }),
    check: async (check: CheckSpec, sha: string) => {
      await barrier(check.name + ':' + sha);
      return { passed: true, log: 'ok' };
    },
    qa: async (sha: string) => {
      await barrier('qa:' + sha);
      return { verdict: 'pass', notes: 'Criteria met' };
    },
  };
  const outcome = await runStory(buildStoryGraph(ports, saver, fast), 'parallel', briefFixture('run-parallel'));
  assert.deepEqual([...started].sort(), ['lint:' + sha1, 'qa:' + sha1, 'tests:' + sha1]);
  assert.equal(outcome.kind, 'candidate');
  assert.ok(outcome.kind === 'candidate' && outcome.checks.every((check) => check.passed && check.sha === sha1));
});

test('a red blocking check sends its log to dev and the correction is checked again', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha2 }],
    checks: { tests: { [sha1]: 'fail' } }, qa: {},
  });
  const outcome = await runStory(graph, 'correction', briefFixture('run-correction'));
  assert.equal(outcome.kind, 'candidate');
  assert.ok(outcome.kind === 'candidate' && outcome.sha === sha2 && outcome.cycles === 2);
  const second = readCalls(log).find((entry) => entry.key === 'dev:2' && entry.phase === 'start');
  assert.deepEqual(second?.feedback, ['tests: npm test failed: expected 3, got 2']);
  for (const key of ['check:lint:', 'check:tests:', 'qa:']) {
    assert.equal(countStarts(log, key + sha1), 1);
    assert.equal(countStarts(log, key + sha2), 1);
  }
});

test('fixCycles bounds the corrections, then the story is blocked with the failing checks', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha2 }, { kind: 'candidate', sha: sha3 }],
    checks: { tests: { [sha1]: 'fail', [sha2]: 'fail', [sha3]: 'fail' } }, qa: {},
  });
  const outcome = await runStory(graph, 'exhausted', briefFixture('run-exhausted'));
  assert.deepEqual(outcome, {
    kind: 'blocked', cycles: 3, reason: 'Blocking checks still fail after 2 corrections: tests',
    failed: [{ name: 'tests', log: 'npm test failed: expected 3, got 2' }],
  });
  assert.equal(countStarts(log, 'dev:4'), 0);
});

test('QA concerns send the change back once, then stay with the candidate for the maintainer', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha2 }], checks: {}, qa: { [sha1]: 'concerns', [sha2]: 'concerns' },
  });
  const outcome = await runStory(graph, 'concerns', briefFixture('run-concerns'));
  assert.ok(outcome.kind === 'candidate' && outcome.sha === sha2 && outcome.cycles === 2);
  assert.equal(outcome.qaRework, 'Empty shelf case not covered');
  assert.deepEqual(outcome.qa.map((item) => item.verdict), ['concerns']);
  assert.deepEqual(readCalls(log).find((entry) => entry.key === 'dev:2')?.feedback, ['qa: Empty shelf case not covered']);
});

test('a correction that changes nothing does not hide that QA was heard once', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha1 }], checks: {}, qa: { [sha1]: 'concerns' },
  });
  const outcome = await runStory(graph, 'concerns-same', briefFixture('run-concerns-same'));
  assert.ok(outcome.kind === 'candidate' && outcome.cycles === 2 && outcome.qaRework !== undefined && outcome.qa.length === 1);
  assert.equal(countStarts(log, 'dev:3'), 0);
});

test('QA concerns already heard with a red check do not send the change back again', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha2 }],
    checks: { tests: { [sha1]: 'fail' } }, qa: { [sha1]: 'concerns', [sha2]: 'concerns' },
  });
  const outcome = await runStory(graph, 'concerns-red', briefFixture('run-concerns-red'));
  assert.ok(outcome.kind === 'candidate' && outcome.sha === sha2 && outcome.qa[0]?.verdict === 'concerns');
  assert.equal(countStarts(log, 'dev:3'), 0);
});

test('a fault seen in the application goes back to dev with the quality concerns, once, and the next one stays with the candidate', async (t) => {
  const { saver } = workspace(t);
  const feedback: string[][] = [];
  const visits = [{ name: 'Open', steps: [{ action: 'open' as const, target: '/', value: '' }] }];
  const ports: StoryPorts = {
    dev: async (input: DevInput) => {
      feedback.push(input.feedback);
      return { kind: 'candidate', sha: [sha1, sha2][input.cycle - 1]! };
    },
    check: async () => ({ passed: true, log: 'ok' }),
    qa: async (sha: string) => sha === sha1 ? { verdict: 'concerns', notes: 'No test' } : { verdict: 'pass', notes: '' },
    look: async (sha: string) => ({ verdict: 'concerns', notes: sha === sha1 ? 'White on white' : 'Still hard to read', visits }),
  };
  const outcome = await runStory(buildStoryGraph(ports, saver, fast), 'look', { ...briefFixture('run-look'), look: true });
  assert.deepEqual(feedback, [[], ['qa: No test', 'look: White on white']]);
  assert.ok(outcome.kind === 'candidate' && outcome.sha === sha2);
  assert.deepEqual([outcome.qaRework, outcome.lookRework, outcome.look], ['No test', 'White on white', { sha: sha2, verdict: 'concerns', notes: 'Still hard to read', visits }]);
});

test('QA concerns that come with the last correction are left to the maintainer', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha2 }, { kind: 'candidate', sha: sha3 }],
    checks: { tests: { [sha1]: 'fail', [sha2]: 'fail' } }, qa: { [sha3]: 'concerns' },
  });
  const outcome = await runStory(graph, 'concerns-late', briefFixture('run-concerns-late'));
  assert.ok(outcome.kind === 'candidate' && outcome.sha === sha3 && outcome.qa[0]?.verdict === 'concerns' && outcome.qaRework === undefined);
  assert.equal(countStarts(log, 'dev:4'), 0);
});

test('a red non-blocking check and a QA review that did not run do not trigger a correction', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }], checks: { lint: { [sha1]: 'fail' } }, qa: { [sha1]: 'fail' },
  });
  const brief: StoryBrief = { ...briefFixture('run-no-correction'), checks: [
    { name: 'lint', run: 'npm run lint', blocking: false }, { name: 'tests', run: 'npm test', blocking: true },
  ] };
  const outcome = await runStory(graph, 'no-correction', brief);
  assert.equal(outcome.kind, 'candidate');
  assert.ok(outcome.kind === 'candidate' && outcome.qa[0]?.verdict === 'not_run' && outcome.checks[0]?.passed === false);
  assert.equal(countStarts(log, 'dev:2'), 0);
});

test('dev needs_input ends the graph before any check', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'needs_input', question: 'ISO dates or DD/MM?' }], checks: {}, qa: {},
  });
  const outcome = await runStory(graph, 'question', briefFixture('run-question'));
  assert.deepEqual(outcome, { kind: 'needs_input', question: 'ISO dates or DD/MM?', cycles: 1 });
  assert.equal(readCalls(log).filter((entry) => entry.port !== 'dev').length, 0);
});

test('a failing branch keeps its siblings results and a resume re-runs only that branch', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }], checks: {}, qa: {}, once: { ['qa:' + sha1]: 'throw' },
  });
  await assert.rejects(runStory(graph, 'branch-failure', briefFixture('run-branch')), /Scripted infrastructure failure/);
  assert.equal(await threadStatus(graph, 'branch-failure'), 'unfinished');
  const outcome = await runStory(graph, 'branch-failure');
  assert.equal(outcome.kind, 'candidate');
  assert.equal(countStarts(log, 'dev:1'), 1);
  assert.equal(countStarts(log, 'check:lint:' + sha1), 1);
  assert.equal(countStarts(log, 'check:tests:' + sha1), 1);
  assert.equal(countStarts(log, 'qa:' + sha1), 2);
});

test('a finished thread returns its stored outcome without running a node', async (t) => {
  const { graph, log } = scripted(t, { dev: [{ kind: 'candidate', sha: sha1 }], checks: {}, qa: {} });
  const first = await runStory(graph, 'finished', briefFixture('run-finished'));
  const calls = readCalls(log).length;
  assert.deepEqual(await runStory(graph, 'finished'), first);
  assert.equal(readCalls(log).length, calls);
  await assert.rejects(runStory(graph, 'finished', briefFixture('run-finished')), /already started/);
});

test('the lifecycle records an outcome once, including one the graph stored before a crash', async (t) => {
  const { dir, graph, log } = scripted(t, { dev: [{ kind: 'candidate', sha: sha1 }], checks: {}, qa: {} });
  const state = new State(join(dir, 'neon.db'));
  t.after(() => state.close());
  const lifecycle = new StoryLifecycle(state, graph, (run) => briefFixture(run.runId), () => 1_000);
  const run = newRun(state, 'run-window', 1_000);
  const threadId = lifecycle.begin(run);
  // Crash window: the graph finished but the controller died before recording the outcome.
  await runStory(graph, threadId, briefFixture(run.runId));
  const calls = readCalls(log).length;
  const outcomes = await lifecycle.recover();
  assert.equal(outcomes.length, 1);
  assert.equal(readCalls(log).length, calls);
  const recorded = state.getRun(run.runId);
  assert.equal(recorded?.status, 'publishing');
  assert.equal(recorded?.verifiedSha, sha1);
  assert.equal(state.getEffect(run.runId, 'push')?.status, 'pending');
  assert.deepEqual(await lifecycle.recover(), []);
  assert.equal(state.listEffects(1_000).length, 1);
});

test('an attempt opened before the first checkpoint starts from the brief on recover', async (t) => {
  const { dir, graph, log } = scripted(t, { dev: [{ kind: 'candidate', sha: sha1 }], checks: {}, qa: {} });
  const state = new State(join(dir, 'neon.db'));
  t.after(() => state.close());
  const lifecycle = new StoryLifecycle(state, graph, (run) => briefFixture(run.runId), () => 1_000);
  const run = newRun(state, 'run-absent', 1_000);
  const threadId = lifecycle.begin(run);
  assert.equal(await threadStatus(graph, threadId), 'absent');
  const [outcome] = await lifecycle.recover();
  assert.equal(outcome?.kind, 'candidate');
  assert.equal(countStarts(log, 'dev:1'), 1);
});

test('the lifecycle turns needs_input into Q1 and blocked into a paused run', async (t) => {
  const { dir, saver, log } = workspace(t);
  const state = new State(join(dir, 'neon.db'));
  t.after(() => state.close());
  const question = buildStoryGraph(new ScriptedStory({
    dev: [{ kind: 'needs_input', question: 'ISO dates or DD/MM?' }], checks: {}, qa: {},
  }, log), saver, fast);
  const asking = new StoryLifecycle(state, question, (run) => briefFixture(run.runId), () => 1_000);
  const first = newRun(state, 'run-q', 1_000);
  asking.begin(first);
  await asking.drive(first.runId);
  assert.equal(state.getRun(first.runId)?.status, 'waiting_input');
  assert.equal(state.getRun(first.runId)?.questionId, 'Q1');
  assert.equal(state.getEffect(first.runId, 'question-Q1')?.type, 'question');

  const blocked = buildStoryGraph(new ScriptedStory({
    dev: [{ kind: 'blocked', reason: 'The spec contradicts the README.' }], checks: {}, qa: {},
  }, log), saver, fast);
  const pausing = new StoryLifecycle(state, blocked, (run) => briefFixture(run.runId), () => 1_000);
  const second = newRun(state, 'run-b', 1_000, 22);
  pausing.begin(second);
  await pausing.drive(second.runId);
  assert.equal(state.getRun(second.runId)?.status, 'blocked');
  assert.match(String(state.getEffect(second.runId, 'blocked')?.payload.body), /contradicts the README/);
});

/** Ports that log their calls; `red` lists the SHAs the `tests` check fails on. */
function recorded(dev: DevResult[], options: { red?: string[]; reviews?: ProportionalityOutput[] } = {}) {
  const calls: string[] = [];
  const inputs: DevInput[] = [];
  const reviews = [...options.reviews ?? []];
  const ports: StoryPorts = {
    dev: async (input) => {
      calls.push('dev:' + input.cycle);
      inputs.push(input);
      return dev[input.cycle - 1]!;
    },
    check: async (check, sha, cycle) => {
      calls.push('check:' + check.name + ':' + cycle);
      const passed = !(check.name === 'tests' && options.red?.includes(sha));
      return { passed, log: passed ? 'ok' : 'expected 3, got 2' };
    },
    qa: async (_sha, _criteria, cycle) => {
      calls.push('qa:' + cycle);
      return { verdict: 'pass', notes: '' };
    },
    proportionality: async (_sha, cycle) => {
      calls.push('proportionality:' + cycle);
      return reviews.shift()!;
    },
  };
  return { calls, inputs, ports };
}

const simplify: ProportionalityOutput = { verdict: 'simplify', criterion: 'one maintainer', reason: 'A plugin system for one command.', alternative: 'One function.' };

test('a red baseline is told to dev, who may repair it; if not, the outcome says the base was red', async (t) => {
  const { saver } = workspace(t);
  const base = briefFixture('run-baseline').baseSha;
  const repaired = recorded([{ kind: 'candidate', sha: sha1 }], { red: [base] });
  const outcome = await runStory(buildStoryGraph(repaired.ports, saver, fast), 'repaired', { ...briefFixture('run-baseline'), baseline: true });
  assert.deepEqual(repaired.calls.slice(0, 3), ['check:lint:0', 'check:tests:0', 'dev:1']);
  assert.match(repaired.inputs[0]!.feedback[0]!, /^Already failing before this story, repair it first\. tests: expected 3/);
  assert.equal(outcome.kind, 'candidate');
  assert.ok(outcome.kind === 'candidate' && outcome.checks.every((check) => check.sha === sha1), 'the baseline results are not the candidate results');

  const stuck = recorded([sha1, sha2, sha3].map((sha) => ({ kind: 'candidate', sha })), { red: [base, sha1, sha2, sha3] });
  const failed = await runStory(buildStoryGraph(stuck.ports, saver, fast), 'stuck', { ...briefFixture('run-stuck'), baseline: true });
  assert.ok(failed.kind === 'blocked' && failed.baseRed === true);
});

test('when dev gives up after a red check, the outcome holds the failed check and says whether the base was red', async (t) => {
  const { saver } = workspace(t);
  const giveUp: DevResult = { kind: 'blocked', reason: 'The check cannot pass here.' };
  const red = recorded([{ kind: 'candidate', sha: sha1 }, giveUp], { red: [sha1] });
  assert.deepEqual(await runStory(buildStoryGraph(red.ports, saver, fast), 'gave-up', briefFixture('run-gave-up')),
    { kind: 'blocked', reason: giveUp.reason, cycles: 2, failed: [{ name: 'tests', log: 'expected 3, got 2' }] });
  // Neither a refused correction nor a commit examined twice hides it or repeats it.
  const refused: DevResult = { kind: 'refused', reason: '.github/ci.yml is outside the paths this story may write.' };
  for (const between of [refused, { kind: 'candidate', sha: sha1 } as const]) {
    const later = recorded([{ kind: 'candidate', sha: sha1 }, between, giveUp], { red: [sha1] });
    assert.deepEqual(await runStory(buildStoryGraph(later.ports, saver, fast), 'gave-up-after-' + between.kind, briefFixture('run-' + between.kind)),
      { kind: 'blocked', reason: giveUp.reason, cycles: 3, failed: [{ name: 'tests', log: 'expected 3, got 2' }] });
  }
  const base = recorded([giveUp], { red: [briefFixture('run-red-base').baseSha] });
  assert.deepEqual(await runStory(buildStoryGraph(base.ports, saver, fast), 'red-base', { ...briefFixture('run-red-base'), baseline: true }),
    { kind: 'blocked', reason: giveUp.reason, cycles: 1, baseRed: true, failed: [{ name: 'tests', log: 'expected 3, got 2' }] });
  // The story had repaired the base before a review sent it back.
  const repaired = recorded([{ kind: 'candidate', sha: sha1, review: true }, giveUp], { red: [briefFixture('run-repaired').baseSha], reviews: [simplify] });
  assert.deepEqual(await runStory(buildStoryGraph(repaired.ports, saver, fast), 'repaired-base', { ...briefFixture('run-repaired'), baseline: true }),
    { kind: 'blocked', reason: giveUp.reason, cycles: 2 });
});

test('a change outside its boundary goes back to dev without a check, within the correction budget', async (t) => {
  const { saver } = workspace(t);
  const refused: DevResult = { kind: 'refused', reason: '.github/ci.yml is outside the paths this story may write.' };
  const corrected = recorded([refused, { kind: 'candidate', sha: sha2 }]);
  const outcome = await runStory(buildStoryGraph(corrected.ports, saver, fast), 'corrected', briefFixture('run-refused'));
  assert.deepEqual(corrected.calls.slice(0, 3), ['dev:1', 'dev:2', 'check:lint:2']);
  assert.deepEqual(corrected.inputs[1]!.feedback, ['boundary: ' + refused.reason]);
  assert.ok(outcome.kind === 'candidate' && outcome.cycles === 2);

  const stubborn = recorded([refused, refused, refused]);
  assert.deepEqual(await runStory(buildStoryGraph(stubborn.ports, saver, fast), 'stubborn', briefFixture('run-stubborn')),
    { kind: 'blocked', reason: refused.reason, cycles: 3 });
  assert.deepEqual(stubborn.calls, ['dev:1', 'dev:2', 'dev:3']);
});

test('a flagged change is reviewed: the first simplify is a correction, a second one is left to the maintainer', async (t) => {
  const { saver } = workspace(t);
  const flagged = (sha: string): DevResult => ({ kind: 'candidate', sha, review: true });
  const plain = recorded([{ kind: 'candidate', sha: sha1 }]);
  await runStory(buildStoryGraph(plain.ports, saver, fast), 'plain', briefFixture('run-plain'));
  assert.ok(!plain.calls.includes('proportionality:1'));

  const twice = recorded([flagged(sha1), flagged(sha2)], { reviews: [simplify, simplify] });
  const outcome = await runStory(buildStoryGraph(twice.ports, saver, fast), 'twice', briefFixture('run-twice'));
  assert.deepEqual(twice.inputs[1]!.feedback, ['proportionality: ' + simplify.reason + ' Smaller option: ' + simplify.alternative]);
  assert.ok(outcome.kind === 'candidate' && outcome.cycles === 2 && outcome.review?.verdict === 'simplify' && outcome.review.sha === sha2);
});

test('an existing candidate is checked again without a dev turn, then corrected if a check is red', async (t) => {
  const { saver } = workspace(t);
  const green = recorded([]);
  const checked = await runStory(buildStoryGraph(green.ports, saver, fast), 'green', { ...briefFixture('run-green'), candidate: sha1 });
  assert.deepEqual(green.calls.sort(), ['check:lint:1', 'check:tests:1', 'qa:1']);
  assert.ok(checked.kind === 'candidate' && checked.sha === sha1);

  const red = recorded([{ kind: 'candidate', sha: sha3 }, { kind: 'candidate', sha: sha2 }], { red: [sha1] });
  const corrected = await runStory(buildStoryGraph(red.ports, saver, fast), 'red', { ...briefFixture('run-red'), candidate: sha1 });
  assert.equal(red.inputs[0]?.cycle, 2, 'the existing candidate counts as the first cycle');
  assert.equal(red.inputs[0]?.previousSha, sha1);
  assert.ok(corrected.kind === 'candidate' && corrected.sha === sha2);
});

// P10: tests red → correction → lint and QA done, tests running → controller SIGKILL → restart.
test('P10: a controller killed while checks run resumes the same thread without duplicates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-p10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls.log');
  const script: StoryScript = {
    dev: [{ kind: 'candidate', sha: sha1 }, { kind: 'candidate', sha: sha2 }],
    checks: { tests: { [sha1]: 'fail', [sha2]: 'pass' } }, qa: {}, once: { ['check:tests:' + sha2]: 'hang' },
  };
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script));
  const child = join(import.meta.dirname, 'fixtures', 'story-child.js');

  const first = spawn(process.execPath, [child, dir, 'begin'], { stdio: 'ignore' });
  // A branch counts as finished once its result is in the checkpoint, a moment after its call has returned.
  const stored = (channel: string) => {
    const graphs = new DatabaseSync(join(dir, 'graphs.db'), { readOnly: true });
    try {
      return graphs.prepare('SELECT 1 FROM writes WHERE channel = ? AND instr(value, ?) > 0').get(channel, sha2) !== undefined;
    } finally {
      graphs.close();
    }
  };
  const crashPoint = () => countStarts(log, 'check:tests:' + sha2) === 1 && stored('checkResults') && stored('qaVerdicts');
  for (let waited = 0; !crashPoint(); waited += 20) {
    if (waited > 10_000) throw new Error('The child never reached the crash point');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  first.kill('SIGKILL');
  await new Promise((resolve) => first.once('exit', resolve));

  const resume = () => new Promise<string>((resolve, reject) => {
    const process2 = spawn(process.execPath, [child, dir, 'recover']);
    let out = '';
    process2.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    process2.once('exit', (code) => code === 0 ? resolve(out) : reject(new Error('recover exited with ' + code)));
  });
  const [outcome] = JSON.parse(await resume()) as { kind: string; sha: string; cycles: number }[];
  assert.equal(outcome?.kind, 'candidate');
  assert.equal(outcome?.sha, sha2);
  assert.equal(outcome?.cycles, 2);

  // Only the interrupted branch ran again; dev, lint and QA were not replayed.
  assert.equal(countStarts(log, 'dev:1'), 1);
  assert.equal(countStarts(log, 'dev:2'), 1);
  assert.equal(countStarts(log, 'check:tests:' + sha2), 2);
  for (const key of ['check:lint:' + sha1, 'check:tests:' + sha1, 'qa:' + sha1, 'check:lint:' + sha2, 'qa:' + sha2]) {
    assert.equal(countStarts(log, key), 1, key);
  }

  const state = new State(join(dir, 'neon.db'));
  try {
    const runId = state.listRuns()[0]?.runId ?? '';
    assert.equal(state.getRun(runId)?.status, 'publishing');
    assert.equal(state.getRun(runId)?.verifiedSha, sha2);
    assert.deepEqual(state.listEffects(Date.now()).map((effect) => effect.actionKey), ['push']);
    assert.deepEqual(state.listAttempts(runId).map((attempt) => attempt.outcome), ['candidate']);
  } finally {
    state.close();
  }

  // A second restart finds nothing open: no call, no new effect.
  const calls = readCalls(log).length;
  assert.deepEqual(JSON.parse(await resume()), []);
  assert.equal(readCalls(log).length, calls);
});
