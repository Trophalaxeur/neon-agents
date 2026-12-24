import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { State, type Run } from '../src/state.js';
import { usageDay, usageReport } from '../src/usage.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const names = new Map([[42, 'shelf']]);
/** Local time: the report cuts its days in the time zone of the process. */
const local = (day: number, hour: number) => new Date(2027, 0, day, hour).getTime();
const run: Run = {
  runId: 'run-1', repoId: 42, issueNumber: 1, profile: 'prepare-backlog', stage: 'propose', status: 'closed', baseRef: 'main', branch: 'b',
  brief: { title: 'Add reading statistics', body: '' }, createdAt: local(3, 9), updatedAt: local(3, 9),
};

function seeded(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'neon-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite3');
  const state = new State(path);
  state.initRepo(42, local(1, 0));
  state.addRun(run);
  state.addRun({ ...run, runId: 'run-2', profile: 'story', brief: { title: 'Count the books', body: '' }, createdAt: local(4, 9) });
  let index = 0;
  const turn = (stage: string, at: number, sessionId: string, usage?: Record<string, unknown>) => {
    const attemptId = 'a-' + ++index;
    state.addAttempt({ attemptId, runId: 'run-2', stage, provider: 'codex', startedAt: at - 1000, endedAt: at, sessionId, outcome: 'candidate' });
    state.appendEvent({ type: 'step.finished', at, actor: 'controller', repoId: 42, issueNumber: 1, runId: 'run-2', stepId: stage, attemptId,
      data: { outcome: 'candidate', provider: 'codex', ...(usage ? { usage: { scope: 'thread', ...usage } } : {}) } });
  };
  turn('dev', local(3, 23), 'thread-1', { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50 });
  // The same thread the next morning: its counter holds what it used the day before.
  turn('dev', local(4, 1), 'thread-1', { inputTokens: 61000, cachedInputTokens: 50400, outputTokens: 1050,
    quota: { usedPercent: 12, windowMinutes: 10080, resetsAt: local(8, 9) } });
  turn('qa', local(4, 2), 'thread-2', { inputTokens: 500, cachedInputTokens: 0, outputTokens: 20 });
  turn('dev', local(4, 3), 'thread-1');
  // A check is not an agent.
  state.appendEvent({ type: 'step.finished', at: local(4, 4), actor: 'controller', repoId: 42, issueNumber: 1, runId: 'run-2', stepId: 'check:test', data: { outcome: 'passed' } });
  return { dir, path, state };
}

test('a day counts what each turn added to its thread, by request and by agent, beside the days before', (t) => {
  const { state } = seeded(t);
  t.after(() => state.close());
  const { subject, body } = usageReport(state, usageDay(local(5, 7)), names);
  assert.equal(subject, 'usage of 2027-01-04: 61 520 tokens, quota at 12 %');
  assert.deepEqual(body.split('\n'), [
    'Neon used 61 520 tokens on 2027-01-04, in 2 agent turns.', '- read for the first time: 10 500', '- read again from the cache: 50 000', '- written: 1 020',
    '- not counted: 1 turn that ended without a figure', '',
    'Codex subscription: 12 % of the weekly quota was used at 01:00, your own use included. It starts again on 2027-01-08 at 09:00.', '',
    'By request:', '- shelf #1 Add reading statistics: 61 520 tokens, 2 turns', '',
    'By agent:', '- Gérard (dev): 61 000 tokens, 1 turn', '- Bernard (qa): 520 tokens, 1 turn', '',
    'The last seven days:', '- 2027-01-04: 61 520 tokens, 2 turns', '- 2027-01-03: 1 050 tokens, 1 turn', '- 2027-01-02: nothing', '- 2027-01-01: nothing',
    '- 2026-12-31: nothing', '- 2026-12-30: nothing', '- 2026-12-29: nothing',
  ]);
});

test('a quiet day says so, and a day is a real date', (t) => {
  const { state } = seeded(t);
  t.after(() => state.close());
  const { subject, body } = usageReport(state, usageDay(0, '2027-01-02'), names);
  assert.equal(subject, 'usage of 2027-01-02: 0 tokens');
  assert.ok(body.startsWith('No agent worked on 2027-01-02.\n\nThe last seven days:\n'));
  for (const day of ['2027-02-30', '02/01/2027', 'yesterday']) assert.throws(() => usageDay(0, day), /--day must be a date/);
});

test('neon admin usage prints the report and mails it when asked', (t) => {
  const { dir, path, state } = seeded(t);
  state.close();
  const msmtp = join(dir, 'msmtp');
  writeFileSync(msmtp, '#!/bin/sh\ncat > ' + join(dir, 'mail.txt') + '\n');
  chmodSync(msmtp, 0o755);
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({
    mode: 'sim', simPath: join(dir, 'sim'), statePath: path, spoolPath: '/tmp', workspacePath: '/tmp', workerSocket: '/tmp/worker.sock',
    projects: [{ owner: 'neon-sim', name: 'shelf', id: 42, baseRef: 'main', policySha: 'b'.repeat(40), actorIds: [17] }],
    alerts: { mail: { from: 'neon@example.test', to: 'admin@example.test', msmtp } },
  }));
  const usage = (...args: string[]) => spawnSync(process.execPath, [cli, 'admin', 'usage', '--config', config, '--day', '2027-01-04', ...args], { encoding: 'utf8' });
  assert.match(usage().stdout, /^usage of 2027-01-04: 61 520 tokens/);
  assert.throws(() => readFileSync(join(dir, 'mail.txt')));
  assert.equal(usage('--mail').status, 0);
  assert.match(readFileSync(join(dir, 'mail.txt'), 'utf8'), /\nSubject: \[neon\] usage of 2027-01-04: 61 520 tokens, quota at 12 %\n[^]*Bernard \(qa\)/);
});
