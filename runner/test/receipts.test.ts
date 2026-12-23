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

const at = Date.parse('2027-01-04T08:00:00Z');

test('a receipt waits out an outage, and is dropped when its comment is gone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-receipts-'));
  const statePath = join(dir, 'state.sqlite3');
  const state = new State(statePath);
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  state.initRepo(42, at);
  const command = { repoId: 42, issueNumber: 1, authorId: 17, createdAt: at, decision: 'ignored', receipt: { reply: 'Refused.' } };
  for (const commentId of [7, 8]) state.addInbox({ ...command, commentId });
  let now = at;
  let outage = true;
  const calls: string[] = [];
  const port: Partial<GitHubPort> = {
    listComments: async () => [],
    acknowledge: async (_repo, comment) => {
      calls.push('eyes ' + comment);
      if (outage) throw new GitHubTransportError('acknowledge comment', 502);
      if (comment === 7) throw new GitHubTransportError('acknowledge comment', 404);
    },
    getOrPostComment: async (_repo, issue, marker) => {
      calls.push('reply ' + marker);
      return { id: 99, issueNumber: issue, authorId: 1, authorType: 'Bot', body: marker, createdAt: '', updatedAt: '', url: '' };
    },
  };
  const cfg = { statePath, projects: [{ id: 42, issueNumbers: [], steeringIssues: [], publish: true }] } as unknown as ControlConfig;
  const controller = new Controller(cfg, state, port as GitHubPort, async () => ({ ok: true, state: 'missing' }), {} as CandidateWork, () => undefined, () => now);

  await controller.tick();
  assert.deepEqual(calls.splice(0), ['eyes 7']);
  assert.equal(state.listReceipts(42).length, 2);

  outage = false;
  now += 2 * 60_000;
  await controller.tick();
  assert.deepEqual(calls.splice(0), ['eyes 7', 'eyes 8', 'reply <!-- neon:reply:8 -->']);
  assert.deepEqual(state.listReceipts(42), []);
  assert.equal(state.getInbox(42, 8)!.decision, 'ignored');
});
