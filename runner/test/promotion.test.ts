import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Project } from '../src/config.js';
import { GitHubRateLimitError, GitHubTransportError } from '../src/github.js';
import type { FlowContext } from '../src/graph-flow.js';
import type { PrepareFlow } from '../src/prepare-flow.js';
import { State, type InboxItem } from '../src/state.js';
import { StoryFlow } from '../src/story-flow.js';

const at = Date.parse('2027-01-04T08:00:00Z');
const commit = 'c'.repeat(40);
const base = 'b'.repeat(40);
const project = { id: 42, baseRef: 'main', steeringIssues: [{ number: 1, lot: 'lot-pilote' }] } as unknown as Project;
const command: InboxItem = { repoId: 42, commentId: 7, issueNumber: 1, authorId: 17, createdAt: at, decision: 'ignored', command: 'promote', commit };

/** A promotion accepted from the maintainer; `write` answers each attempt to move the branch. */
function accepted(t: TestContext, write: (calls: number) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'neon-promotion-'));
  const state = new State(join(dir, 'state.sqlite3'));
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  state.initRepo(42, at);
  const calls = { count: 0 };
  const gh = {
    branchSha: async (_repo: unknown, branch: string) => branch === 'main' ? base : commit,
    contains: async (_repo: unknown, head: string, ancestor: string) => head === ancestor || head === commit,
    fastForward: async () => write(++calls.count),
  };
  const append: FlowContext['event'] = (type, _run, fields) => { state.appendEvent({ type, at, actor: 'controller', repoId: 42, ...fields }); };
  const gate: FlowContext['gate'] = (decision, run, fields) => append('gate.decided', run, { ...fields, data: { ...decision } });
  const contained: FlowContext['contained'] = (_key, operation) => operation();
  const ctx = { state, gh, now: () => at, log: () => undefined, event: append, gate, contained } as unknown as FlowContext;
  const flow = new StoryFlow(ctx, undefined as unknown as PrepareFlow);
  flow.promote(project, { ...command }, (item) => { state.addInbox(item); });
  return { flow, calls, stored: () => state.getInbox(42, 7)!, rules: () => state.listEvents({ repoId: 42 }).map(({ data }) => data.rule ?? data.decision) };
}

test('a final refusal by GitHub ends the promotion instead of retrying it for ever', async (t) => {
  const { flow, calls, stored, rules } = accepted(t, () => { throw new GitHubTransportError('fast-forward branch', 403); });
  await flow.promotions(project);
  await flow.promotions(project);
  assert.equal(calls.count, 1);
  assert.equal(stored().decision, 'ignored');
  assert.deepEqual(rules(), ['fast-forward', 'github-refused']);
});

test('an outage or a rate limit keeps the promotion for the next pass', async (t) => {
  const { flow, calls, stored, rules } = accepted(t, (count) => {
    if (count === 1) throw new GitHubTransportError('fast-forward branch');
    if (count === 2) throw new GitHubRateLimitError('fast-forward branch', 403, at + 60_000);
  });
  await assert.rejects(flow.promotions(project), GitHubTransportError);
  await assert.rejects(flow.promotions(project), GitHubRateLimitError);
  assert.equal(stored().decision, 'deferred_promote');
  await flow.promotions(project);
  assert.equal(calls.count, 3);
  assert.equal(stored().decision, 'accepted');
  assert.deepEqual(rules(), ['fast-forward', 'promote']);
});
