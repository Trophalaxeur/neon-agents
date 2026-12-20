import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { NodeSqliteSaver } from '../src/graphs/checkpointer.js';
import { StoryLifecycle } from '../src/graphs/lifecycle.js';
import {
  buildStoryGraph, runStory, threadStatus, type CheckSpec, type StoryBrief, type StoryPorts,
} from '../src/graphs/story.js';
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
  });
  assert.equal(countStarts(log, 'dev:4'), 0);
});

test('a red non-blocking check and QA concerns do not trigger a correction', async (t) => {
  const { graph, log } = scripted(t, {
    dev: [{ kind: 'candidate', sha: sha1 }], checks: { lint: { [sha1]: 'fail' } }, qa: { [sha1]: 'concerns' },
  });
  const brief: StoryBrief = { ...briefFixture('run-advisory'), checks: [
    { name: 'lint', run: 'npm run lint', blocking: false }, { name: 'tests', run: 'npm test', blocking: true },
  ] };
  const outcome = await runStory(graph, 'advisory', brief);
  assert.equal(outcome.kind, 'candidate');
  assert.ok(outcome.kind === 'candidate' && outcome.qa[0]?.verdict === 'concerns' && outcome.checks[0]?.passed === false);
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
  const crashPoint = () => {
    const calls = readCalls(log);
    const ended = (key: string) => calls.some((entry) => entry.key === key && entry.phase === 'end');
    return countStarts(log, 'check:tests:' + sha2) === 1 && ended('check:lint:' + sha2) && ended('qa:' + sha2);
  };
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
