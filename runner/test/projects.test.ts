import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Alerts } from '../src/alerts.js';
import type { CandidateWork } from '../src/candidate.js';
import { parseControlConfig, projectSchema, type ControlConfig } from '../src/config.js';
import { GitHubTransportError, type GitHubPort } from '../src/github.js';
import { projectsOf, repositoriesOf } from '../src/projects.js';
import { State, type Run } from '../src/state.js';
import { Controller } from '../src/workflow.js';

const at = Date.parse('2027-01-04T08:00:00Z');
const paths = { statePath: '/tmp/s', spoolPath: '/tmp', workspacePath: '/tmp', workerSocket: '/tmp/w' };
const declared = { owner: 'neon-sim', name: 'shelf', id: 42, baseRef: 'main', policySha: 'b'.repeat(40), actorIds: [17], publish: true };
const frontDesk = { owner: 'neon-sim', name: 'requests', id: 7, actorIds: [17] };
const created = projectSchema.parse({ ...declared, name: 'medieval-tic-tac-toe', id: 43, autonomy: 'autonomous' });
const run: Run = {
  runId: 'run-1', repoId: 7, issueNumber: 1, profile: 'desk', stage: 'intake', status: 'closed', baseRef: 'main', branch: 'neon/request-1',
  brief: { title: 'A game', body: '' }, createdAt: at, updatedAt: at,
};

function opened(t: TestContext): { state: State; config: (fields: object) => ControlConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'neon-projects-'));
  const statePath = join(dir, 'state.sqlite3');
  const state = new State(statePath);
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  state.initRepo(7, at);
  state.addRun(run);
  return { state, config: (fields) => parseControlConfig({ mode: 'sim', simPath: dir, ...paths, statePath, ...fields }) };
}

test('Neon needs a project or a front desk, and each repository once', () => {
  const parse = (fields: object) => parseControlConfig({ mode: 'sim', simPath: '/tmp/sim', ...paths, ...fields });
  assert.throws(() => parse({}), /a project or a front desk/);
  assert.equal(parse({ frontDesk }).projects.length, 0);
  assert.throws(() => parse({ frontDesk, projects: [{ ...declared, id: 7 }] }), /ids must be unique/);
});

test('the projects Neon created come after those the operator declares, whose settings win', (t) => {
  const { state, config } = opened(t);
  state.addProject(created, 'run-1', at + 1);
  assert.equal(state.getCursor(43)?.activatedAt, at + 1);
  const names = (cfg: ControlConfig) => repositoriesOf(cfg, state).map(({ name, autonomy }) => name + ' ' + autonomy);
  assert.deepEqual(names(config({ projects: [declared], frontDesk })), ['requests supervised', 'shelf supervised', 'medieval-tic-tac-toe autonomous']);
  const searching = (cfg: ControlConfig) => repositoriesOf(cfg, state).filter(({ research }) => research).map(({ name }) => name);
  assert.deepEqual(searching(config({ projects: [declared], frontDesk })), []);
  assert.deepEqual(searching(config({ projects: [declared], frontDesk, research: {} })), ['requests', 'medieval-tic-tac-toe'], 'a declared project says so itself');
  assert.deepEqual(projectsOf(config({ projects: [{ ...declared, id: 43 }] }), state).map(({ name }) => name), ['shelf']);
  assert.throws(() => state.addProject(created, 'run-1', at + 2), /UNIQUE/);
});

test('a created project that GitHub no longer shows is left aside, and holds no other one', async (t) => {
  const { state, config } = opened(t);
  state.addProject(created, 'run-1', at);
  const polled: number[] = [];
  let gone = true;
  const port: Partial<GitHubPort> = {
    listComments: async ({ id }) => {
      polled.push(id);
      if (id === 43 && gone) throw new GitHubTransportError('list repository comments', 404);
      return [];
    },
  };
  const mails: string[] = [];
  const heartbeats: string[] = [];
  const alerts: Alerts = { heartbeat: async (status) => { heartbeats.push(status); }, mail: async (subject) => { mails.push(subject); } };
  let now = at;
  const controller = new Controller(config({ projects: [declared] }), state, port as GitHubPort, async () => ({ ok: true, reconciled: true }),
    {} as CandidateWork, () => undefined, () => now, alerts, { roles: new Map() });
  await controller.tick();
  now += 30 * 60_000;
  await controller.tick();
  assert.deepEqual(polled.splice(0), [42, 43, 42, 42]);
  assert.deepEqual(mails, ['medieval-tic-tac-toe is out of reach']);
  assert.deepEqual(heartbeats, ['up', 'up']);
  now += 31 * 60_000;
  await controller.tick();
  assert.deepEqual(polled.splice(0), [42, 43]);
  gone = false;
  now += 61 * 60_000;
  await controller.tick();
  now += 60_000;
  await controller.tick();
  assert.deepEqual(polled, [42, 43, 42, 43]);
  assert.equal(mails.length, 1);
});
