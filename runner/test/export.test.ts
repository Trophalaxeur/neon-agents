import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promptPath, State, type Run } from '../src/state.js';
import { writeJournal } from '../src/trace/export.js';

const t0 = Date.parse('2027-01-04T08:00:00Z');
/** What the test reads of the exported files. */
interface Index { sessions: { id: string; title: string; request: string; project?: string; runs: { runId: string }[] }[]; agents: { persona: string; roles: { name: string }[] }[] }
interface RunFile { steps: { persona: string; prompt?: string; tokens?: object; received: { attemptId?: string }[]; produced: object[] }[] }
const repos = new Map([[4200, 'neon-sim/desk'], [4242, 'neon-sim/board']]);

test('the exported journal groups runs by request, links the steps and leaves what did not change', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'neon-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const statePath = join(root, 'state.sqlite3');
  const out = join(root, 'journal');
  const state = new State(statePath);
  t.after(() => state.close());
  for (const id of repos.keys()) state.initRepo(id, t0);

  const run = (runId: string, repoId: number, profile: string, minutes: number, more: Partial<Run> = {}): Run => ({
    runId, repoId, issueNumber: 1, profile, stage: profile, status: 'closed', baseRef: 'main', branch: 'none',
    brief: { title: 'Board', body: 'A board. Ask owner@example.org.' }, createdAt: t0 + minutes * 60_000, updatedAt: t0 + minutes * 60_000, ...more,
  });
  const step = (attemptId: string, { runId, repoId }: Run, role: string, at: number, inputs: object[], usage?: object) => {
    const base = { repoId, issueNumber: 1, runId, stepId: role, attemptId, actor: 'role:' + role };
    state.addAttempt({ attemptId, runId, stage: role, provider: 'codex', startedAt: t0 + at, endedAt: t0 + at + 10, outcome: 'output' });
    state.appendEvent({ ...base, type: 'step.started', at: t0 + at, data: { role, provider: 'codex', inputs } });
    state.addArtifact({ runId, stepId: role, attemptId, role, roleVersion: '1.0.0', schema: role + '@1', createdAt: t0 + at + 10, content: { by: role } });
    state.appendEvent({ ...base, type: 'step.finished', at: t0 + at + 10, data: { outcome: 'output', provider: 'codex', ...(usage ? { usage } : {}) } });
  };
  // Blocked at the desk once, asked again there, then prepared twice in the project.
  const desk = run('desk-1', 4200, 'desk', 0);
  const again = run('desk-2', 4200, 'desk', 1, { resumedFrom: 'desk-1' });
  const prepared = run('prepare-1', 4242, 'prepare', 2, { requestedBy: { repoId: 4200, issue: 1, runId: 'desk-2' } });
  const follow = run('prepare-2', 4242, 'prepare', 3, { instruction: 'prepare-1', status: 'waiting_approval' });
  const other = run('prepare-3', 4242, 'prepare', 4, { issueNumber: 9, brief: { title: 'Another request', body: '' } });
  for (const item of [desk, again, prepared, follow, other]) state.addRun(item);
  step('desk-2-spec', again, 'spec', 100, [{ type: 'issue', ref: '#1' }]);
  step('prepare-1-triage', prepared, 'triage', 200, [{ type: 'spec@1', ref: 'desk-2-spec', from: 'spec' }], { inputTokens: 100, cachedInputTokens: 60, outputTokens: 5 });
  step('prepare-2-dev', follow, 'dev', 300, []);
  step('prepare-2-qa', follow, 'qa', 400, [{ type: 'candidate', ref: 'c'.repeat(40), from: 'dev' }]);
  mkdirSync(dirname(promptPath(statePath, 'prepare-1-triage')));
  writeFileSync(promptPath(statePath, 'prepare-1-triage'), 'You are Monique.');

  const read = (name: string): unknown => JSON.parse(readFileSync(join(out, name), 'utf8'));
  assert.deepEqual(writeJournal(state, out, { repos, statePath, now: t0 + 600_000 }), { sessions: 2, runs: 5, written: 5 });
  const index = read('index.json') as Index;
  assert.deepEqual(index.sessions.map((session) => [session.id, session.title, session.project, session.runs.map((item) => item.runId)]), [
    ['prepare-3', 'Another request', 'neon-sim/board', ['prepare-3']],
    ['desk-1', 'Board', 'neon-sim/board', ['desk-1', 'desk-2', 'prepare-1', 'prepare-2']],
  ]);
  assert.equal(index.sessions[1]?.request, 'A board. Ask [email].');
  assert.deepEqual(index.agents.find(({ persona }) => persona === 'Bernard')?.roles.map(({ name }) => name), ['qa']);
  const triage = (read('runs/prepare-1.json') as RunFile).steps[0]!;
  assert.deepEqual([triage.persona, triage.prompt, triage.tokens, triage.produced], ['Monique', 'You are Monique.', { fresh: 40, cached: 60, written: 5 }, [{ schema: 'triage@1', content: { by: 'triage' } }]]);
  assert.deepEqual(triage.received, [{ type: 'spec@1', ref: 'desk-2-spec', from: 'spec', attemptId: 'desk-2-spec', runId: 'desk-2' }]);
  assert.equal((read('runs/prepare-2.json') as RunFile).steps[1]?.received[0]?.attemptId, 'prepare-2-dev');
  // Read by another user of the machine, whatever the umask of the service.
  for (const [name, mode] of [['.', 0o755], ['runs', 0o755], ['index.json', 0o644], ['README.md', 0o644], ['runs/desk-1.json', 0o644]] as const) {
    assert.equal(statSync(join(out, name)).mode & 0o777, mode, name);
  }

  // Only the run at work is written again, until something happens to another one.
  writeFileSync(join(out, 'runs', 'gone.json'), '{}');
  assert.equal(writeJournal(state, out, { repos, statePath, now: t0 + 700_000 }).written, 1);
  assert.equal(existsSync(join(out, 'runs', 'gone.json')), false);
  state.appendEvent({ type: 'effect.confirmed', at: t0 + 700_000, actor: 'controller', repoId: 4242, issueNumber: 9, runId: 'prepare-3', data: { actionKey: 'x', type: 'comment' } });
  assert.equal(writeJournal(state, out, { repos, statePath, now: t0 + 800_000 }).written, 2);
});
