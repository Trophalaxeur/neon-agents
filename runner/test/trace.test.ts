import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { frozenMarker, State, type EventInput, type Run } from '../src/state.js';
import { duration, renderRunHtml } from '../src/trace/html.js';
import { listTraces, traceRun } from '../src/trace/projection.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const t0 = Date.parse('2027-01-04T08:00:00Z');
const second = 1000;
const run: Run = {
  runId: 'run-trace', repoId: 4242, issueNumber: 42, profile: 'poc-docs', stage: 'publish', status: 'pr_open',
  baseRef: 'main', branch: 'neon/issue-42', brief: { title: 'Statistics <script>alert(1)</script>', body: 'NEON_SENTINEL_BRIEF' },
  createdAt: t0, updatedAt: t0 + 900 * second, baseSha: 'a'.repeat(40), specificationsRef: 'b'.repeat(40),
  promptVersion: 'poc-docs-1', candidateSha: 'c'.repeat(40), verifiedSha: 'c'.repeat(40), prNumber: 7,
};

function seeded(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'neon-trace-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite3');
  const state = new State(path);
  state.initRepo(run.repoId, t0 - 3600 * second);
  state.addRun(run);
  const at = (seconds: number) => t0 + seconds * second;
  const event = (type: EventInput['type'], seconds: number, fields: Partial<EventInput> = {}) =>
    state.appendEvent({ type, at: at(seconds), actor: 'controller', repoId: run.repoId, issueNumber: run.issueNumber, runId: run.runId, ...fields });
  state.appendEvent({ type: 'gate.decided', at: at(-30), actor: 'github:666', repoId: run.repoId, issueNumber: 42,
    data: { gate: 'admission', rule: 'maintainer-id', verdict: 'refused', reason: 'The author is not an authorised maintainer.' } });
  event('run.admitted', 0, { actor: 'github:17' });
  state.addAttempt({ attemptId: 'dev-1', runId: run.runId, stage: 'dev', provider: 'codex', startedAt: at(60), endedAt: at(120), outcome: 'needs_input' });
  event('route.selected', 60, { stepId: 'dev', attemptId: 'dev-1', data: { provider: 'codex', model: 'provider-default', effort: 'provider-default', rule: 'default-provider' } });
  event('step.started', 60, { stepId: 'dev', attemptId: 'dev-1', data: { role: 'dev', roleVersion: 'poc-docs-1', provider: 'codex', inputs: [{ type: 'issue', ref: '#42' }] } });
  const artifact = state.addArtifact({ runId: run.runId, stepId: 'dev', attemptId: 'dev-1', role: 'dev', roleVersion: 'poc-docs-1',
    schema: 'provider-result@1', createdAt: at(120), content: { outcome: 'needs_input', message: 'ISO or DD/MM?' } });
  event('step.finished', 120, { stepId: 'dev', attemptId: 'dev-1', data: { outcome: 'needs_input', durationMs: 60 * second, artifacts: [artifact] } });
  event('run.waiting', 120, { data: { reason: 'question', questionId: 'Q1' } });
  event('run.resumed', 600, { actor: 'github:17', data: { cause: 'answer', questionId: 'Q1' } });
  state.addAttempt({ attemptId: 'dev-2', runId: run.runId, stage: 'dev', provider: 'codex', startedAt: at(660), endedAt: at(720), outcome: 'candidate' });
  event('step.started', 660, { stepId: 'dev', attemptId: 'dev-2', data: { role: 'dev', provider: 'codex' } });
  event('step.finished', 720, { stepId: 'dev', attemptId: 'dev-2', data: { outcome: 'candidate' } });
  event('decision.recorded', 720, { data: { decision: 'verify', reason: 'candidate inside the publication boundary' } });
  state.addAttempt({ attemptId: 'verify-1', runId: run.runId, stage: 'verify', startedAt: at(780), endedAt: at(781), outcome: 'verified' });
  event('step.started', 780, { stepId: 'verify', attemptId: 'verify-1', data: { role: 'verifier' } });
  event('step.finished', 781, { stepId: 'verify', attemptId: 'verify-1', data: { outcome: 'verified' } });
  event('decision.recorded', 781, { data: { decision: 'publish', reason: 'checks passed' } });
  event('effect.intent', 781, { data: { actionKey: 'push', type: 'push', target: 'branch:neon/issue-42' } });
  event('gate.decided', 840, { data: { gate: 'publication', rule: 'verified-sha', verdict: 'allowed', reason: 'The verified SHA is the candidate.' } });
  event('effect.confirmed', 841, { data: { actionKey: 'push', type: 'push' } });
  event('run.waiting', 900, { data: { reason: 'merge', pr: 7 } });
  state.close();
  return { path, at };
}

test('the trace projection is read-only, repeatable and measures active time and waits', (t) => {
  const { path, at } = seeded(t);
  const reader = new State(path, { readOnly: true });
  t.after(() => reader.close());
  const first = traceRun(reader, run.runId, at(1000));
  assert.deepEqual(traceRun(reader, run.runId, at(1000)), first);
  assert.throws(() => reader.setPaused(true, at(1000), 'operator', 'x'), /readonly/);

  assert.equal(first.metrics.activeMs, 121 * second);
  assert.deepEqual(first.metrics.waitMs, { question: 480 * second, merge: 100 * second });
  assert.equal(first.metrics.publishMs, 119 * second);
  assert.equal(first.metrics.refusals, 1);
  assert.equal(first.timeline.at(-1)?.ongoing, true);
  assert.deepEqual(first.path.engaged.map((step) => [step.stepId, step.attempts]), [['dev', 2], ['verify', 1]]);
  assert.equal(first.path.current.blocker, 'waiting: merge');
  assert.deepEqual(first.steps[0]?.artifacts.map((item) => item.summary), ['needs_input: ISO or DD/MM?']);
  assert.deepEqual(first.steps[1]?.decisions.map((item) => item.decision), ['verify']);
  assert.deepEqual(first.effects.map((effect) => [effect.actionKey, effect.status, effect.history.map((item) => item.state)]),
    [['push', 'applied', ['proposed', 'allowed', 'applied']]]);
  assert.equal(first.gates[0]?.data.rule, 'maintainer-id');

  const html = renderRunHtml(first);
  assert.match(html, /Statistics &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html + JSON.stringify(first), /NEON_SENTINEL_BRIEF/);
  assert.match(html, /href="#step-dev-1"/);
  assert.equal(duration(1_133_000), '18 min 53 s');

  const listed = listTraces(reader, run.repoId, 42);
  assert.deepEqual(listed.runs.map((item) => [item.runId, item.status, item.refusals]), [[run.runId, 'pr_open', 0]]);
  assert.equal(listed.refusals.length, 1);
});

test('neon trace and neon admin work from the controller configuration', (t) => {
  const { path } = seeded(t);
  const config = join(path, '..', 'config.json');
  writeFileSync(config, JSON.stringify({
    mode: 'sim', simPath: join(path, '..', 'sim'), statePath: path, spoolPath: '/tmp', workspacePath: '/tmp', workerSocket: '/tmp/worker.sock',
    projects: [{ owner: 'neon-sim', name: 'shelf', id: 4242, baseRef: 'main', policySha: 'b'.repeat(40), issueNumbers: [42], actorIds: [17], publish: true }],
  }));
  const neon = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--config', config], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const listed = JSON.parse(neon('trace', 'list', '--issue', '42')) as { repo: string; runs: { runId: string }[] }[];
  assert.deepEqual(listed.map(({ repo, runs }) => [repo, runs[0]?.runId]), [['neon-sim/shelf', run.runId]]);
  const unknown = spawnSync(process.execPath, [cli, 'trace', 'list', '--repo', 'pantry', '--config', config], { encoding: 'utf8' });
  assert.match(unknown.stderr, /Unknown repository pantry\. Neon works in: neon-sim\/shelf/);
  assert.equal((JSON.parse(neon('trace', 'show', run.runId, '--format', 'json')) as { run: { issueNumber: number } }).run.issueNumber, 42);
  const out = join(path, '..', 'run.html');
  neon('trace', 'show', run.runId, '--out', out);
  assert.equal(existsSync(out), true);
  const site = join(path, '..', 'site');
  assert.deepEqual(JSON.parse(neon('trace', 'site', '--out', site)), { runs: 1, requests: 0 });
  const index = readFileSync(join(site, 'index.html'), 'utf8');
  assert.match(index, new RegExp('href="runs/' + run.runId + '.html"'));
  assert.match(index, /<td>shelf #42<\/td>.*maintainer-id/);
  assert.match(readFileSync(join(site, 'runs', run.runId + '.html'), 'utf8'), /href="..\/index.html"/);

  assert.deepEqual(JSON.parse(neon('trace', 'export', '--out', join(path, '..', 'journal'))), { sessions: 1, runs: 1, written: 1 });

  neon('admin', 'note', '--reason', 'Claude freed the disk by hand.', '--repo', 'shelf', '--issue', '42');
  const alone = spawnSync(process.execPath, [cli, 'admin', 'note', '--reason', 'x', '--issue', '42', '--config', config], { encoding: 'utf8' });
  assert.match(alone.stderr, /--issue needs --repo/);

  assert.deepEqual(JSON.parse(neon('admin', 'pause', '--reason', 'maintenance')), { changed: true });
  assert.equal((JSON.parse(neon('admin', 'status')) as { control: { paused: boolean } }).control.paused, true);
  writeFileSync(frozenMarker(path), JSON.stringify({ errstr: 'disk I/O error' }));
  assert.deepEqual(JSON.parse(neon('admin', 'resume', '--reason', 'disk replaced')), { changed: true, unfrozen: true });
  assert.equal(existsSync(frozenMarker(path)), false);
  const missing = spawnSync(process.execPath, [cli, 'admin', 'pause', '--config', config], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Missing --reason/);

  const reader = new State(path, { readOnly: true });
  t.after(() => reader.close());
  assert.deepEqual(reader.listEvents({ runless: true }).filter((event) => event.type.startsWith('control.')).map((event) => [event.type, event.data.cause]),
    [['control.paused', undefined], ['control.resumed', undefined], ['control.resumed', 'freeze']]);
  assert.deepEqual(reader.listEvents().filter(({ type }) => type === 'intervention.recorded').map(({ actor, repoId, issueNumber, data }) => ({ actor, repoId, issueNumber, data })),
    [{ actor: 'operator', repoId: 4242, issueNumber: 42, data: { repo: 'shelf', reason: 'Claude freed the disk by hand.' } }]);
});

test('a preparation trace names the personas and waits for the lot approval', () => {
  const state = new State(':memory:');
  try {
    const prepare: Run = { ...run, runId: 'run-prepare', profile: 'prepare', stage: 'approval', status: 'waiting_approval', branch: 'neon/lot/lot-pilote' };
    state.initRepo(run.repoId, t0);
    state.addRun(prepare);
    const at = (seconds: number) => t0 + seconds * second;
    state.addAttempt({ attemptId: 'run-prepare-p1', runId: prepare.runId, stage: 'prepare', startedAt: at(1), endedAt: at(30), outcome: 'plan' });
    state.appendEvent({ type: 'step.started', at: at(1), actor: 'controller', runId: prepare.runId, attemptId: 'run-prepare-p1', stepId: 'prepare',
      data: { role: 'prepare-graph', graph: 'prepare' } });
    for (const [index, role] of ['triage', 'planner'].entries()) {
      const attemptId = 'run-prepare-p1-' + role + '-1';
      state.addAttempt({ attemptId, runId: prepare.runId, stage: role, provider: 'codex', startedAt: at(2 + index * 10), endedAt: at(10 + index * 10),
        outcome: 'output', parentId: 'run-prepare-p1' });
      state.appendEvent({ type: 'step.started', at: at(2 + index * 10), actor: 'role:' + role, runId: prepare.runId, attemptId, stepId: role,
        data: { role, roleVersion: role + '@1.0.0', persona: role === 'triage' ? 'Monique' : 'Martine', provider: 'codex' } });
    }
    state.appendEvent({ type: 'run.waiting', at: at(40), actor: 'controller', runId: prepare.runId, data: { reason: 'approval', lot: 'lot-pilote', version: 1 } });
    const trace = traceRun(state, prepare.runId, at(100));
    assert.deepEqual(trace.steps.map((step) => [step.role, step.persona]),
      [['prepare-graph', 'Marcel'], ['triage', 'Monique'], ['planner', 'Martine']]);
    assert.equal(trace.path.current.blocker, 'waiting: approval');
    assert.match(renderRunHtml(trace), /Monique/);
  } finally {
    state.close();
  }
});

test('a story trace keeps checks that ran side by side apart, counts their time once and reports the merge', () => {
  const state = new State(':memory:');
  try {
    const merge = 'd'.repeat(40);
    const story: Run = { ...run, runId: 'run-story', profile: 'story', stage: 'journal', status: 'closed', branch: 'neon/lot-pilote/v1-us1',
      baseRef: 'neon/integration', mergeSha: merge };
    state.initRepo(run.repoId, t0);
    state.addRun(story);
    const at = (seconds: number) => t0 + seconds * second;
    const event = (type: EventInput['type'], seconds: number, fields: Partial<EventInput> = {}) =>
      state.appendEvent({ type, at: at(seconds), actor: 'controller', runId: story.runId, ...fields });
    const attempt = (stage: string, role: string, start: number, end: number, outcome: string) => {
      const attemptId = 'run-story-s1-' + stage.replace(':', '-') + '-' + start;
      state.addAttempt({ attemptId, runId: story.runId, stage, startedAt: at(start), endedAt: at(end), outcome, parentId: 'run-story-s1' });
      return { started: () => event('step.started', start, { stepId: stage, attemptId, data: { role } }),
        finished: () => event('step.finished', end, { stepId: stage, attemptId, data: { outcome } }) };
    };
    event('run.admitted', 0);
    state.addAttempt({ attemptId: 'run-story-s1', runId: story.runId, stage: 'story', startedAt: at(10), endedAt: at(200), outcome: 'candidate' });
    event('step.started', 10, { stepId: 'story', attemptId: 'run-story-s1', data: { role: 'story-graph', graph: 'story' } });
    const dev = attempt('dev', 'dev', 20, 100, 'candidate');
    const lint = attempt('check:lint', 'verifier', 100, 120, 'passed');
    const tests = attempt('check:test', 'verifier', 110, 180, 'checks_failed');
    dev.started(); dev.finished();
    lint.started(); tests.started(); lint.finished(); tests.finished();
    event('step.finished', 200, { stepId: 'story', attemptId: 'run-story-s1', data: { outcome: 'candidate', cycles: 2 } });
    event('decision.recorded', 200, { data: { decision: 'publish' } });
    event('effect.intent', 200, { data: { actionKey: 'push-cccccccccccc', type: 'push', target: 'branch:neon/lot-pilote/v1-us1' } });
    event('gate.decided', 210, { data: { gate: 'publication', rule: 'verified-sha', verdict: 'allowed', reason: 'The verified SHA is the candidate.' } });
    event('effect.confirmed', 211, { data: { actionKey: 'push-cccccccccccc', type: 'push' } });
    event('run.waiting', 220, { data: { reason: 'merge', pr: 7 } });
    state.answerDecision(state.openDecision(story, 'US1 is larger than its need.', ['keep', 'simplify'], at(200)), 31, at(240), 'keep');
    event('run.finished', 260, { data: { status: 'closed' } });

    const trace = traceRun(state, story.runId, at(300));
    assert.deepEqual(trace.timeline.map((segment) => [segment.stepId ?? segment.reason ?? segment.kind, segment.durationMs / second, segment.outcome]), [
      ['queue', 20, undefined], ['dev', 80, 'candidate'], ['check:lint', 20, 'passed'], ['check:test', 70, 'checks_failed'],
      ['queue', 20, undefined], ['publish', 20, undefined], ['merge', 40, undefined],
    ]);
    assert.equal(trace.metrics.activeMs, 160 * second);
    assert.equal(trace.metrics.corrections, 1);
    assert.deepEqual(trace.path.planned, ['dev', 'publish', 'merge']);
    assert.equal(trace.lineage.mergeSha, merge);
    assert.deepEqual(trace.effects[0]?.history.map((item) => item.state), ['proposed', 'allowed', 'applied']);
    assert.deepEqual(trace.questions.map((item) => [item.questionId, item.answer]), [['D1', 'keep']]);
    assert.match(renderRunHtml(trace), /merge<\/b> <span class="badge ok">done/);
  } finally {
    state.close();
  }
});
