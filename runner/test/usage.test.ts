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
  const turn = (stage: string, at: number, sessionId: string, usage?: Record<string, unknown>, startedAt = at - 1000) => {
    const attemptId = 'a-' + ++index;
    state.addAttempt({ attemptId, runId: 'run-2', stage, provider: 'codex', startedAt, endedAt: at, sessionId, outcome: 'candidate' });
    state.appendEvent({ type: 'step.finished', at, actor: 'controller', repoId: 42, issueNumber: 1, runId: 'run-2', stepId: stage, attemptId,
      data: { outcome: 'candidate', provider: 'codex', ...(usage ? { usage: { scope: 'thread', ...usage } } : {}) } });
  };
  turn('dev', local(3, 23), 'thread-1', { model: 'gpt-6.3-astra', inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50 });
  // The same thread the next morning: its counter holds what it used the day before.
  turn('dev', local(4, 1), 'thread-1', { model: 'gpt-6.3-astra', inputTokens: 61000, cachedInputTokens: 50400, outputTokens: 1050,
    quota: { usedPercent: 12, windowMinutes: 10080, resetsAt: local(8, 9) } });
  turn('qa', local(4, 2), 'thread-2', { model: 'gpt-6-luna', inputTokens: 500, cachedInputTokens: 0, outputTokens: 20 });
  turn('dev', local(4, 3), 'thread-1');
  // A check is not an agent.
  state.appendEvent({ type: 'step.finished', at: local(4, 4), actor: 'controller', repoId: 42, issueNumber: 1, runId: 'run-2', stepId: 'check:test', data: { outcome: 'passed' } });
  return { dir, path, state, turn };
}

test('a day counts what each turn added to its thread, by request and by agent, beside the days before', (t) => {
  const { state } = seeded(t);
  t.after(() => state.close());
  const { subject, body } = usageReport(state, usageDay(local(5, 7)), names);
  assert.equal(subject, 'usage of 2027-01-04: 61 520 tokens, about $0.14, quota at 12 %');
  assert.deepEqual(body.split('\n'), [
    'Neon used 61 520 tokens on 2027-01-04, in 2 agent turns: about $0.14.', '- read for the first time: 10 500, about $0.08',
    '- read again from the cache: 50 000, about $0.02', '- written: 1 020, about $0.04', '- not counted: 1 turn that ended without a figure', '',
    'None of this is billed, the subscription is a flat price. The amounts are what the same tokens would cost through the API, '
      + 'at the public prices of 2026-12-25 per million tokens:',
    '- gpt-6-luna: $0.1 read, $0.01 read again, $0.5 written', '- gpt-6.3-astra: $8 read, $0.4 read again, $40 written', '',
    'Codex subscription: 12 % of the weekly quota was used at 01:00, Neon and your own use together. It starts again on 2027-01-08 at 09:00.', '',
    'By request:', '- shelf #1 Add reading statistics: 61 520 tokens, 2 turns, about $0.14', '',
    'By agent:', '- Gérard (dev): 61 000 tokens, 1 turn, about $0.14', '- Bernard (qa): 520 tokens, 1 turn, under $0.01', '',
    'The last seven days:', '- 2027-01-04: 61 520 tokens, 2 turns, about $0.14', '- 2027-01-03: 1 050 tokens, 1 turn, under $0.01', '- 2027-01-02: nothing', '- 2027-01-01: nothing',
    '- 2026-12-31: nothing', '- 2026-12-30: nothing', '- 2026-12-29: nothing',
  ]);
});

test('the quota gained while an agent worked is Neon\'s, the rest is not', (t) => {
  const { state, turn } = seeded(t);
  t.after(() => state.close());
  const quota = (day: number, usedPercent: number, usedBefore?: number) => ({
    inputTokens: 10, outputTokens: 1, quota: { usedPercent, windowMinutes: 10080, resetsAt: local(day, 9), ...(usedBefore === undefined ? {} : { usedBefore }) } });
  const split = (day: number) => usageReport(state, local(day, 0), names).body.split('\n').filter((line) => /worked: |the rest of the time|not split/.test(line));
  const line = (neon: number, others: number) => ['- while an agent of Neon worked: about ' + neon + ' %',
    '- the rest of the time, your own use and any trial of Neon outside its requests: about ' + others + ' %'];
  // The turn of the 4th was not measured as it began: what the window held before the first measure has no owner.
  turn('dev', local(5, 10), 't-3', quota(8, 20, 17), local(5, 9));
  assert.deepEqual(split(5), [...line(3, 0), '- not split, before the first measure on 2027-01-05 at 09:00: 17 %']);
  // Two turns side by side share one gain (22 to 26); before them, 20 to 22, no agent worked.
  turn('qa', local(6, 11), 't-4', quota(8, 25, 22), local(6, 9));
  turn('dev', local(6, 12), 't-5', quota(8, 26, 23), local(6, 10));
  assert.deepEqual(split(6), [...line(7, 2), '- not split, before the first measure on 2027-01-05 at 09:00: 17 %']);
  // A new window: all it held before the first turn is not Neon's.
  turn('dev', local(9, 12), 't-6', quota(15, 9, 4), local(9, 11));
  assert.deepEqual(split(9), line(5, 4));
});

test('a model without a known price is named and left out of the amounts', (t) => {
  const { state, turn } = seeded(t);
  t.after(() => state.close());
  turn('dev', local(5, 10), 't-3', { model: 'gpt-9-nova', inputTokens: 1000, outputTokens: 10 });
  const { body } = usageReport(state, local(5, 0), names);
  assert.match(body, /in 1 agent turn: about \$0\.00\./);
  assert.match(body, /\n- gpt-9-nova: price unknown, left out of the amounts\n/);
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
  assert.match(usage().stdout, /^usage of 2027-01-04: 61 520 tokens, about \$0\.14/);
  assert.throws(() => readFileSync(join(dir, 'mail.txt')));
  assert.equal(usage('--mail').status, 0);
  assert.match(readFileSync(join(dir, 'mail.txt'), 'utf8'), /\nSubject: \[neon\] usage of 2027-01-04: 61 520 tokens, about \$0\.14, quota at 12 %\n[^]*Bernard \(qa\)/);
});
