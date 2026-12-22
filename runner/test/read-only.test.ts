import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CandidateWork } from '../src/candidate.js';
import type { ControlConfig } from '../src/config.js';
import { GitHubTransportError, type GitHubPort } from '../src/github.js';
import { State } from '../src/state.js';
import { Controller } from '../src/workflow.js';

const minute = 60_000;

test('a runner that only reads GitHub reports its health, and only a lasting failure turns it down', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-read-only-'));
  const statePath = join(dir, 'state.sqlite3');
  const state = new State(statePath);
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.parse('2027-01-04T08:00:00Z');
  let failing = false;
  const calls: string[] = [];
  const gh = new Proxy({}, {
    get: (_target, name) => async () => {
      calls.push(String(name));
      if (failing) throw new GitHubTransportError('list issue comments', 404);
      return [];
    },
  }) as GitHubPort;
  const cfg = {
    statePath, projects: [{ id: 42, issueNumbers: [], steeringIssues: [{ number: 1, lot: 'lot-pilote' }], publish: false }],
  } as unknown as ControlConfig;
  const beats: string[] = [];
  const controller = new Controller(cfg, state, gh, () => assert.fail('no worker call expected'), {} as CandidateWork, () => undefined, () => now,
    { heartbeat: async (status) => { beats.push(status); }, mail: async () => undefined });

  await controller.tick();
  failing = true;
  now += 2 * minute;
  await controller.tick();
  now += 16 * minute;
  await controller.tick();
  failing = false;
  now += 2 * minute;
  await controller.tick();

  assert.deepEqual(beats, ['up', 'up', 'down', 'up']);
  assert.deepEqual([...new Set(calls)], ['listIssueComments']);
});
