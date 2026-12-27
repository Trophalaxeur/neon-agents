// Scenario runner for `neon sim run`: a real Controller, State and GitCandidateWork against the simulated
// GitHub and the in-process worker, on a virtual clock. Steps are human actions and controller ticks;
// expectations are checked on the final simulated GitHub and on the Neon state.
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Alerts } from '../alerts.js';
import { backupState } from '../backup.js';
import { GitCandidateWork } from '../candidate.js';
import { parseControlConfig, type ControlConfig } from '../config.js';
import type { Repo } from '../github.js';
import { appSchema } from '../look.js';
import { repositoriesOf } from '../projects.js';
import { simBotId, simFaults, SimulatedAccount, SimulatedGithub, type SimSnapshot } from '../github-sim.js';
import { resume } from '../ops.js';
import { frozenMarker, State, type Run } from '../state.js';
import { writeJournal } from '../trace/export.js';
import { renderRunHtml } from '../trace/html.js';
import { traceRun } from '../trace/projection.js';
import type { WorkerRequest } from '../worker/index.js';
import { Controller } from '../workflow.js';
import { appOutcomes, InProcessApps } from './apps.js';
import { InProcessWorker } from './worker.js';

export const maintainerId = 17;
const startTime = Date.parse('2027-01-04T09:00:00Z');
const pollMs = 60_000;
const idleTicks = 5;
const maxSettleTicks = 60;

const issueNumber = z.number().int().positive();
const issueKey = z.string().regex(/^[1-9]\d*$/);
const author = z.union([z.literal('maintainer'), z.literal('bot'), z.number().int().positive()]);
const botAuthorId = 49_000_001;
const deskKey = 'desk';
const runStatus = z.enum(['queued', 'running', 'waiting_input', 'waiting_quota', 'verifying', 'publishing', 'pr_open', 'blocked', 'closed',
  'preparing', 'proposing', 'waiting_approval']);
const projectKey = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

const expectationSchema = z.strictObject({
  /** The project these expectations are about; the first one when absent. */
  project: projectKey.optional(),
  runs: z.record(issueKey, z.strictObject({
    status: runStatus.optional(),
    question: z.string().regex(/^Q[1-9]\d*$/).optional(),
    prHeadVerified: z.literal(true).optional(),
  })).default({}),
  noRun: z.array(issueNumber).default([]),
  counters: z.strictObject({
    commentPosts: z.number().int().nonnegative(), pullCreates: z.number().int().nonnegative(),
    pushes: z.number().int().nonnegative(), labels: z.number().int().nonnegative(),
    issueCreates: z.number().int().nonnegative(), issueUpdates: z.number().int().nonnegative(),
    merges: z.number().int().nonnegative(), promotions: z.number().int().nonnegative(),
    acknowledgements: z.number().int().nonnegative(), repositoryCreates: z.number().int().nonnegative(),
  }).partial().default({}),
  /** Label → number of issues carrying it. */
  labelled: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  /** Lot name → its latest version in the Neon state. */
  lots: z.record(z.string().min(1), z.strictObject({
    version: z.number().int().positive().optional(),
    status: z.enum(['proposing', 'proposed', 'approved', 'stale', 'done']).optional(),
    stories: z.number().int().nonnegative().optional(),
    /** Stories of the lot whose merge is proven, in the order of their merges, whatever the version. */
    merged: z.array(z.string()).optional(),
    /** Each story points at a distinct issue that exists and carries its marker, or is the steering issue. */
    issuesLinked: z.literal(true).optional(),
  }).nullable()).default({}),
  branches: z.record(z.string(), z.enum(['present', 'absent'])).default({}),
  /** Pull request → its state on the simulated GitHub. */
  pulls: z.record(issueKey, z.enum(['open', 'closed', 'merged'])).default({}),
  /** Files under `.neon/journal/` on the integration branch, one commit each. */
  journal: z.array(z.string()).optional(),
  /** Text that some Neon comment on the issue must contain. */
  commented: z.record(issueKey, z.array(z.string().min(1))).default({}),
  /** Subjects of the mails, in order; each must contain its text. */
  mailed: z.array(z.string().min(1)).optional(),
  /** Visits replayed at each deployment the test environment was asked for, the last one being the head of `main`. */
  deployed: z.array(z.number().int().nonnegative()).optional(),
  /** Whether the last of them came with packages. */
  packaged: z.boolean().optional(),
  mainUnchanged: z.literal(true).optional(),
  /** Branch whose head `main` must be at. */
  mainAt: z.string().min(1).optional(),
  /** Issues that must be closed on the simulated GitHub. */
  closed: z.array(issueNumber).default([]),
  botComments: z.record(issueKey, z.number().int().nonnegative()).default({}),
  /** `<branch>:<path>` → text the file must contain on that branch. */
  contents: z.record(z.string().regex(/^[^:]+:[^:]+$/), z.string().min(1)).default({}),
  /** Issue → event types that must appear in this order (other events may come between) in its latest run. */
  events: z.record(issueKey, z.array(z.string().min(1)).min(1)).default({}),
  /** Gate decisions that must be in the journal, with or without a run. */
  gates: z.array(z.strictObject({
    issue: issueNumber.optional(), rule: z.string().min(1), verdict: z.enum(['allowed', 'refused', 'deferred']),
  })).default([]),
  /** Role → version recorded when its agent started (`planner@1.0.0+project@1.1.0` with a project role). */
  roleVersions: z.record(z.string().min(1), z.string().min(1)).default({}),
  /** Role → those whose results its agent was given, over all its turns. */
  givenBy: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
  /** The exported journal: the profiles of the runs of each session, latest session first. Its links between steps must all be known. */
  sessions: z.array(z.array(z.string().min(1))).optional(),
  paused: z.boolean().optional(),
  frozen: z.boolean().optional(),
  heartbeat: z.enum(['up', 'down']).optional(),
  mails: z.number().int().nonnegative().optional(),
  /** Text that must appear in no export (journal, artifacts, trace JSON and HTML) and no Neon comment or PR. */
  noLeak: z.array(z.string().min(4)).default([]),
});

const stepSchema = z.union([
  z.strictObject({ issue: z.strictObject({
    title: z.string().min(1), body: z.string(), labels: z.array(z.string().min(1)).max(5).default([]), project: projectKey.optional(),
    author: author.default('maintainer'),
  }) }),
  /** `{head:<branch>}` in the body stands for the current head of that branch. */
  z.strictObject({ comment: z.strictObject({ issue: issueNumber, author, body: z.string().min(1), project: projectKey.optional() }) }),
  /** Edits the last comment posted by the scenario. */
  z.strictObject({ edit: z.strictObject({ body: z.string().min(1) }) }),
  z.strictObject({ tick: z.number().int().positive().max(100) }),
  z.strictObject({ settle: z.literal(true) }),
  z.strictObject({ restart: z.literal(true) }),
  z.strictObject({ fault: z.enum(simFaults), project: projectKey.optional() }),
  /** The maintainer edits an issue: `replace` changes one text of its body. */
  z.strictObject({ editIssue: z.strictObject({
    issue: issueNumber, title: z.string().min(1).optional(), replace: z.strictObject({ from: z.string().min(1), to: z.string() }).optional(),
  }) }),
  z.strictObject({ close: z.union([issueNumber, z.strictObject({ issue: issueNumber, project: projectKey })]) }),
  /** The maintainer deletes an issue, or GitHub no longer lets Neon read it, then does again. */
  z.strictObject({ delete: issueNumber }),
  z.strictObject({ refuse: issueNumber }),
  z.strictObject({ show: issueNumber }),
  /** The operator runs `neon admin note`. */
  z.strictObject({ note: z.string().min(1) }),
  /** The maintainer gives the App the right to create repositories, or takes it back. */
  z.strictObject({ creation: z.enum(['allowed', 'refused']) }),
  /** The same for the right to write issues and pull requests: Neon still reads them. */
  z.strictObject({ writes: z.enum(['allowed', 'refused']) }),
  /** Somebody creates a repository Neon knows nothing about. */
  z.strictObject({ repository: z.string().min(1) }),
  z.strictObject({ reopen: issueNumber }),
  /** A human commits a file to a branch. */
  z.strictObject({ commit: z.strictObject({ branch: z.string().min(1), path: z.string().min(1), content: z.string() }) }),
  /** Somebody takes the last commit off a branch. */
  z.strictObject({ rewind: z.string().min(1) }),
  /** A human merges a branch into another one, without a pull request. */
  z.strictObject({ mergeBranch: z.strictObject({ from: z.string().min(1), into: z.string().min(1) }) }),
  /** The state is copied while the controller runs, or a stopped controller starts again on the last copy. */
  z.strictObject({ state: z.enum(['backup', 'restore']) }),
  /** The controller is killed while it waits for the next check, restarts and goes on. */
  z.strictObject({ crash: z.literal('check') }),
  /** The worker refuses to start anything for that many seconds. */
  z.strictObject({ busy: z.number().int().positive() }),
  z.strictObject({ merge: z.strictObject({ pr: issueNumber, squash: z.boolean().default(false) }) }),
  /** The operator runs `neon admin pause|resume`. */
  z.strictObject({ admin: z.enum(['pause', 'resume']) }),
  /** The controller's state becomes read-only (every write fails) or writable again. */
  z.strictObject({ storage: z.enum(['readonly', 'writable']) }),
  /** Expectations checked at this point of the scenario. */
  z.strictObject({ check: expectationSchema }),
]);

const simProjectSchema = z.strictObject({
  key: projectKey,
  seed: z.string().regex(/^[a-z0-9-]+$/),
  issueNumbers: z.array(issueNumber).max(10).default([]),
  steeringIssues: z.array(z.strictObject({ number: issueNumber, lot: z.string().min(1) })).max(5).default([]),
  /** Overrides of the project budgets, validated by the project schema. */
  budgets: z.record(z.string(), z.number()).optional(),
  autonomy: z.enum(['supervised', 'autonomous']).default('supervised'),
  /** Set in the contract of the seed repository before Neon starts. */
  contract: z.strictObject({
    humanStops: z.array(z.string()).optional(), calibration: z.number().optional(), app: appSchema.optional(), packages: z.literal('npm').optional(), writePaths: z.array(z.string()).optional(), checks: z.array(z.unknown()).optional(),
  }).optional(),
  /** Requests of the project may have facts looked up on the web. */
  research: z.boolean().default(false),
  /** Operator bound on what the project's stories may write. */
  writePaths: z.array(z.string()).default(['src/', 'test/', 'docs/']),
});

export const scenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  covers: z.array(z.string()).default([]),
  seed: z.string().regex(/^[a-z0-9-]+$/).default('recette'),
  issueNumbers: z.array(issueNumber).min(1).max(10).default([1, 2, 3]),
  /** Several projects driven by one controller; without it, one project from `seed` and `issueNumbers`. */
  projects: z.array(simProjectSchema).max(3).optional(),
  /** A front desk beside them, or alone: the project `desk`. What Neon creates there is known by its name. */
  frontDesk: z.strictObject({ projectsPer24h: z.number().optional() }).optional(),
  /** Outside data the operator offers to projects. */
  sources: z.array(z.string().min(1)).default([]),
  /** Neon searches the web, and these words never leave the house. */
  research: z.strictObject({ privateWords: z.array(z.string()).default([]) }).optional(),
  /** Gives Neon a test environment, and says what comes of each deployment; the last one stands for those after it. */
  testEnvironment: z.array(z.enum(appOutcomes)).min(1).optional(),
  steps: z.array(stepSchema).min(1),
  expect: z.union([expectationSchema, z.array(expectationSchema).min(1)]),
});

export type Scenario = z.infer<typeof scenarioSchema>;
type Expectation = z.infer<typeof expectationSchema>;

export interface ScenarioReport {
  id: string;
  title: string;
  passed: boolean;
  failures: string[];
  ticks: number;
  baseSha: string;
  runs: { issue: number; runId: string; status: string; stage: string; verifiedSha?: string; prNumber?: number }[];
  github: Pick<SimSnapshot, 'counters' | 'branches'> & { pulls: { number: number; head: string; headSha: string; state: string }[] };
  events: Record<string, unknown>[];
  alerts: { heartbeats: { status: string; message: string }[]; mails: string[] };
}

export const fixturesDir = fileURLToPath(new URL('../../../fixtures/', import.meta.url));

export function loadScenarios(paths: string[]): Scenario[] {
  const files = paths.flatMap((path) => statSync(path).isDirectory()
    ? readdirSync(path).filter((name) => name.endsWith('.yaml')).sort().map((name) => join(path, name))
    : [path]);
  return files.map((file) => {
    const parsed = scenarioSchema.safeParse(parse(readFileSync(file, 'utf8')));
    if (!parsed.success) throw new Error(file + ': ' + z.prettifyError(parsed.error));
    return parsed.data;
  });
}

/** A copy of a seed repository with more in its contract. */
function seedWith(from: string, to: string, more: object): string {
  cpSync(from, to, { recursive: true });
  const contract = join(to, '.neon', 'config.json');
  writeFileSync(contract, JSON.stringify({ ...JSON.parse(readFileSync(contract, 'utf8')) as object, ...more }, null, 2) + '\n');
  return to;
}

interface SimProject {
  key: string;
  repo: Repo;
  gh: SimulatedGithub;
  baseSha: string;
}

export async function runScenario(scenario: Scenario, fixtures = fixturesDir): Promise<ScenarioReport> {
  const root = mkdtempSync(join(tmpdir(), 'neon-scenario-'));
  let time = startTime;
  const now = () => time;
  const accountDir = join(root, 'github');
  const account = new SimulatedAccount(accountDir, now);
  const declared = scenario.projects ?? (scenario.frontDesk ? [] : [{ key: 'shelf', seed: scenario.seed, issueNumbers: scenario.issueNumbers, steeringIssues: [], writePaths: ['docs/'], autonomy: 'supervised' as const, research: false }]);
  const projects: SimProject[] = declared.map((item, index) => {
    const repo = { owner: 'neon-sim', name: item.key, id: 4242 + index };
    const dir = join(accountDir, item.key);
    const seed = 'contract' in item && item.contract ? seedWith(join(fixtures, item.seed), join(root, 'seeds', item.key), item.contract) : join(fixtures, item.seed);
    const baseSha = SimulatedGithub.init(dir, repo, seed);
    return { key: item.key, repo, gh: account.named(item.key)!.gh, baseSha };
  });
  if (scenario.frontDesk) {
    const repo = { owner: 'neon-sim', name: deskKey, id: 4200 };
    SimulatedGithub.create(join(accountDir, deskKey), repo);
    projects.unshift({ key: deskKey, repo, gh: account.named(deskKey)!.gh, baseSha: '' });
  }
  const byKey = (key?: string): SimProject => {
    const found = key === undefined ? projects[0] : projects.find((item) => item.key === key);
    if (found) return found;
    const created = account.named(key!);
    if (!created) throw new Error('Unknown scenario project ' + key + ' among ' + account.names().join(', '));
    return { key: key!, ...created, baseSha: created.gh.firstCommit() };
  };
  const primary = projects[0]!;
  const config: ControlConfig = parseControlConfig({
    mode: 'sim', simPath: accountDir, statePath: join(root, 'state.sqlite3'), spoolPath: join(root, 'spool'),
    workspacePath: join(root, 'workspace'), workerSocket: join(root, 'worker.sock'), pollMs,
    ...(scenario.testEnvironment ? { apps: { socket: join(root, 'apps.sock'), spoolPath: join(root, 'apps'), domain: 'apps.example.test' } } : {}),
    ...(scenario.frontDesk ? { frontDesk: { ...primary.repo, actorIds: [maintainerId], ...scenario.frontDesk } } : {}),
    ...(scenario.research ? { research: scenario.research } : {}),
    sources: scenario.sources.map((name) => ({ name, description: 'Synthetic data named ' + name + '.' })),
    projects: declared.map((item) => ({
      ...byKey(item.key).repo, baseRef: 'main', policySha: byKey(item.key).baseSha, issueNumbers: item.issueNumbers,
      steeringIssues: item.steeringIssues, actorIds: [maintainerId], publish: true, writePaths: item.writePaths, autonomy: item.autonomy, research: item.research, ...(item.budgets ? { budgets: item.budgets } : {}),
    })),
  });
  mkdirSync(config.spoolPath, { mode: 0o750 });
  mkdirSync(config.workspacePath, { mode: 0o700 });
  const worker = new InProcessWorker(config.spoolPath);
  const apps = scenario.testEnvironment && new InProcessApps(config.apps!.spoolPath, scenario.testEnvironment);
  const work = new GitCandidateWork(account, config.workspacePath, config.spoolPath, config.apps?.spoolPath);
  const events: Record<string, unknown>[] = [];
  const alertLog: ScenarioReport['alerts'] = { heartbeats: [], mails: [] };
  const alerts: Alerts = {
    heartbeat: async (status, message) => { alertLog.heartbeats.push({ status, message }); },
    mail: async (subject) => { alertLog.mails.push(subject); },
  };
  let state = new State(config.statePath);
  let crashArmed = false;
  let busyMs = 0;
  const call = async (request: WorkerRequest) => {
    // What an interrupted poll throws when the service stops: the thread stays open, to be resumed.
    if (crashArmed && request.op === 'status' && state.getAttempt(request.attemptId)?.stage.startsWith('check:')) throw new DOMException('Stopped', 'AbortError');
    if (busyMs > 0 && (request.op === 'start' || request.op.endsWith('Start'))) return { ok: false as const, error: 'No free slot in the worker' };
    return worker.handle(request);
  };
  const controller = () => new Controller(config, state, account, call, work,
    (event, fields) => { events.push({ at: new Date(time).toISOString(), event, ...fields }); }, now, alerts,
    { pause: (ms) => { busyMs -= ms; return new Promise((resolve) => setImmediate(resolve)); }, ...(apps ? { apps: (request) => apps.handle(request) } : {}) });
  let control = controller();
  let ticks = 0;
  const reopen = async (readOnly: boolean) => {
    await control.settle();
    state.close();
    state = new State(config.statePath, { readOnly });
    control = controller();
  };

  let copy: string | undefined;
  /** As an operator does it: the controller is stopped, the copy replaces the state and its write-ahead files. */
  const restore = async () => {
    if (!copy) throw new Error('state: nothing was copied yet');
    await control.settle();
    state.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(config.statePath + suffix, { force: true });
    copyFileSync(copy, config.statePath);
    state = new State(config.statePath);
    control = controller();
  };

  const tick = async () => {
    try {
      await control.tick();
      // Preparations run in the background in the service; a scenario waits for them, to stay deterministic.
      await control.settle();
    } catch (error) {
      // The service logs a failed tick and keeps polling; the scenario does the same.
      events.push({ at: new Date(time).toISOString(), event: 'tick_failed', type: error instanceof Error ? error.name : 'unknown' });
    }
    ticks++;
    time += pollMs;
  };
  const fingerprint = () => JSON.stringify([account.names().map((name) => account.named(name)!.gh.snapshot()), state.listRuns(), state.listAttempts(),
    state.listEffects(Number.MAX_SAFE_INTEGER)]);
  const settle = async () => {
    let idle = 0;
    for (let count = 0; idle < idleTicks; count++) {
      if (count >= maxSettleTicks) throw new Error('The scenario did not settle within ' + maxSettleTicks + ' ticks');
      const before = fingerprint();
      await tick();
      idle = fingerprint() === before ? idle + 1 : 0;
    }
  };
  const verify = (expect: Expectation) => {
    const project = byKey(expect.project);
    return check(expect, {
      gh: project.gh, repoId: project.repo.id, state, baseSha: project.baseSha, alerts: alertLog, deployed: apps?.asked ?? [],
      frozen: existsSync(frozenMarker(config.statePath)), now: time, exported: () => {
        const repos = new Map(repositoriesOf(config, state).map(({ id, owner, name }) => [id, owner + '/' + name]));
        writeJournal(state, join(root, 'journal'), { repos, statePath: config.statePath, now: time });
        return readJournal(join(root, 'journal'));
      },
    }).map((failure) => (scenario.projects || scenario.frontDesk ? project.key + ': ' : '') + failure);
  };

  try {
    await tick(); // Activation: commands older than the controller's activation are ignored.
    const failures: string[] = [];
    let lastComment: { project: SimProject; id: number } | undefined;
    for (const [index, step] of scenario.steps.entries()) {
      if ('issue' in step) {
        const { title, body, labels, project, author: by } = step.issue;
        byKey(project).gh.createIssue(title, body, labels, by === 'maintainer' ? maintainerId : by === 'bot' ? botAuthorId : by);
      } else if ('creation' in step) primary.gh.allowCreation(step.creation === 'allowed');
      else if ('writes' in step) primary.gh.allowWrites(step.writes === 'allowed');
      else if ('repository' in step) SimulatedGithub.create(join(accountDir, step.repository), { owner: 'neon-sim', name: step.repository, id: 9000 }, 'Somebody else’s');
      else if ('comment' in step) {
        const { issue, author: by } = step.comment;
        const project = byKey(step.comment.project);
        const { branches } = project.gh.snapshot();
        const body = step.comment.body.replace(/\{head:([^}]+)\}/g, (_match, branch: string) => {
          const head = branches[branch];
          if (!head) throw new Error('comment: no branch ' + branch);
          return head;
        });
        lastComment = { project, id: (by === 'bot' ? project.gh.comment(issue, botAuthorId, body, 'Bot')
          : project.gh.comment(issue, by === 'maintainer' ? maintainerId : by, body)).id };
      } else if ('edit' in step) {
        if (lastComment === undefined) throw new Error('edit: no comment posted yet');
        lastComment.project.gh.editComment(lastComment.id, step.edit.body);
      } else if ('tick' in step) for (let count = 0; count < step.tick; count++) await tick();
      else if ('settle' in step) await settle();
      else if ('restart' in step) await reopen(false);
      else if ('fault' in step) byKey(step.project).gh.armFault(step.fault);
      else if ('admin' in step) {
        if (step.admin === 'pause') state.setPaused(true, time, 'operator', 'scenario pause', primary.repo.id);
        else resume(state, config.statePath, primary.repo.id, 'scenario resume', time);
      } else if ('storage' in step) await reopen(step.storage === 'readonly');
      else if ('state' in step) {
        if (step.state === 'backup') copy = (await backupState(config.statePath, join(root, 'backups'), 1, time)).file;
        else await restore();
      }
      else if ('editIssue' in step) {
        const { issue, title, replace } = step.editIssue;
        const body = primary.gh.snapshot().issues.find((item) => item.number === issue)?.body ?? '';
        if (replace && !body.includes(replace.from)) throw new Error('editIssue: #' + issue + ' does not contain ' + JSON.stringify(replace.from));
        primary.gh.editIssue(issue, { title, body: replace && body.replace(replace.from, replace.to) });
      } else if ('close' in step) {
        if (typeof step.close === 'number') primary.gh.closeIssue(step.close);
        else byKey(step.close.project).gh.closeIssue(step.close.issue);
      } else if ('delete' in step) primary.gh.deleteIssue(step.delete);
      else if ('refuse' in step) primary.gh.refuseIssue(step.refuse);
      else if ('show' in step) primary.gh.showIssue(step.show);
      else if ('note' in step) state.appendEvent({ type: 'intervention.recorded', at: time, actor: 'operator', repoId: primary.repo.id, data: { reason: step.note } });
      else if ('reopen' in step) primary.gh.reopenIssue(step.reopen);
      else if ('commit' in step) primary.gh.commitFile(step.commit.branch, step.commit.path, step.commit.content);
      else if ('rewind' in step) primary.gh.rewindBranch(step.rewind);
      else if ('mergeBranch' in step) primary.gh.mergeBranch(step.mergeBranch.from, step.mergeBranch.into);
      else if ('busy' in step) busyMs = step.busy * 1000;
      else if ('crash' in step) {
        crashArmed = true;
        await tick();
        await tick();
        crashArmed = false;
        if (!events.some((entry) => entry.event === 'story_drive_stopped')) throw new Error('crash: no check was running');
        await reopen(false);
      } else if ('check' in step) failures.push(...verify(step.check).map((failure) => 'step ' + (index + 1) + ': ' + failure));
      else primary.gh.merge(step.merge.pr, step.merge.squash);
      time += 1000;
    }
    for (const expect of Array.isArray(scenario.expect) ? scenario.expect : [scenario.expect]) failures.push(...verify(expect));
    await control.settle();
    const snapshot = primary.gh.snapshot();
    const runs = state.listRuns();
    return {
      id: scenario.id, title: scenario.title, ticks, baseSha: primary.baseSha, failures, passed: failures.length === 0,
      runs: runs.map((run) => ({ issue: run.issueNumber, runId: run.runId, status: run.status, stage: run.stage,
        verifiedSha: run.verifiedSha, prNumber: run.prNumber })),
      github: { counters: snapshot.counters, branches: snapshot.branches,
        pulls: snapshot.pulls.map((pull) => ({ number: pull.number, head: pull.head, headSha: pull.headSha, state: pull.state })) },
      events, alerts: alertLog,
    };
  } finally {
    await control.settle().catch(() => undefined);
    state.close();
    account.close();
    rmSync(root, { recursive: true, force: true });
  }
}

interface CheckContext {
  gh: SimulatedGithub;
  repoId: number;
  state: State;
  baseSha: string;
  alerts: ScenarioReport['alerts'];
  deployed: InProcessApps['asked'];
  frozen: boolean;
  now: number;
  exported: () => ExportedJournal;
}

interface ExportedJournal {
  text: string;
  index: { sessions: { runs: { runId: string; profile: string }[] }[] };
  runs: { steps: { attemptId: string; provider?: string; prompt?: string; received: { from?: string; attemptId?: string }[] }[] }[];
}

function readJournal(dir: string): ExportedJournal {
  const files = readdirSync(join(dir, 'runs')).map((name) => readFileSync(join(dir, 'runs', name), 'utf8'));
  const index = readFileSync(join(dir, 'index.json'), 'utf8');
  return { text: [index, ...files].join('\n'), index: JSON.parse(index) as ExportedJournal['index'], runs: files.map((file) => JSON.parse(file) as ExportedJournal['runs'][number]) };
}

function check(expect: Expectation, context: CheckContext): string[] {
  const { gh, state, baseSha, repoId } = context;
  const snapshot = gh.snapshot();
  const runs = state.listRuns().filter((run) => run.repoId === repoId);
  const failures: string[] = [];
  const latest = (issue: number) => runs.filter((run) => run.issueNumber === issue).at(-1);
  for (const [key, expected] of Object.entries(expect.runs)) {
    const run = latest(Number(key));
    if (!run) {
      failures.push('issue #' + key + ': no run');
      continue;
    }
    if (expected.status && run.status !== expected.status) failures.push('issue #' + key + ': status ' + run.status + ', expected ' + expected.status);
    if (expected.question && run.questionId !== expected.question) failures.push('issue #' + key + ': question ' + run.questionId + ', expected ' + expected.question);
    if (expected.prHeadVerified) {
      const pull = snapshot.pulls.find((item) => item.number === run.prNumber);
      if (!run.verifiedSha || pull?.headSha !== run.verifiedSha || snapshot.branches[run.branch] !== run.verifiedSha) {
        failures.push('issue #' + key + ': PR head is not the verified SHA');
      }
    }
  }
  for (const issue of expect.noRun) if (latest(issue)) failures.push('issue #' + issue + ': unexpected run');
  for (const [name, value] of Object.entries(expect.counters)) {
    const actual = snapshot.counters[name as keyof SimSnapshot['counters']] ?? 0;
    if (actual !== value) failures.push('counter ' + name + ': ' + actual + ', expected ' + value);
  }
  for (const [branch, presence] of Object.entries(expect.branches)) {
    if ((snapshot.branches[branch] !== undefined) !== (presence === 'present')) failures.push('branch ' + branch + ': expected ' + presence);
  }
  for (const [number, expected] of Object.entries(expect.pulls)) {
    const pull = snapshot.pulls.find((item) => item.number === Number(number));
    const actual = pull ? (pull.merged ? 'merged' : pull.state) : 'absent';
    if (actual !== expected) failures.push('pull request #' + number + ': ' + actual + ', expected ' + expected);
  }
  if (expect.journal) {
    const files = gh.filesUnder('neon/integration', '.neon/journal/');
    if (files.join() !== [...expect.journal].sort().join()) failures.push('journal: [' + files.join(', ') + '], expected [' + expect.journal.join(', ') + ']');
    const commits = gh.commitsTouching('neon/integration', '.neon/journal/');
    if (commits.length !== expect.journal.length || commits.some((commit) => commit.files.some((file) => !file.startsWith('.neon/journal/')))) {
      failures.push('journal: ' + commits.length + ' commits for ' + expect.journal.length + ' entries, or one touching other files');
    }
  }
  for (const [key, texts] of Object.entries(expect.commented)) {
    const comments = snapshot.comments.filter((comment) => comment.issueNumber === Number(key) && comment.authorId === simBotId).map((comment) => comment.body);
    for (const text of texts) if (!comments.some((body) => body.includes(text))) failures.push('issue #' + key + ': no Neon comment contains ' + JSON.stringify(text));
  }
  if (expect.mailed) {
    const { mails } = context.alerts;
    if (mails.length !== expect.mailed.length || expect.mailed.some((text, index) => !mails[index]?.includes(text))) {
      failures.push('mails [' + mails.join(' | ') + '], expected [' + expect.mailed.join(' | ') + ']');
    }
  }
  if (expect.packaged !== undefined && context.deployed.at(-1)?.packages !== expect.packaged) failures.push('packages of the last deployment: expected ' + expect.packaged);
  if (expect.deployed) {
    const visits = context.deployed.map((item) => item.visits);
    if (visits.join() !== expect.deployed.join()) failures.push('deployments with [' + visits.join(', ') + '] visits, expected [' + expect.deployed.join(', ') + ']');
    if (visits.length && context.deployed.at(-1)!.sha !== snapshot.branches.main) failures.push('the last deployment is not the head of main');
  }
  if (expect.mainUnchanged && snapshot.branches.main !== baseSha) failures.push('main moved from the seed SHA');
  if (expect.mainAt && snapshot.branches.main !== snapshot.branches[expect.mainAt]) failures.push('main is not at the head of ' + expect.mainAt);
  for (const number of expect.closed) {
    if (snapshot.issues.find((issue) => issue.number === number)?.state !== 'closed') failures.push('issue #' + number + ' is not closed');
  }
  for (const [key, count] of Object.entries(expect.botComments)) {
    const actual = snapshot.comments.filter((comment) => comment.issueNumber === Number(key) && comment.authorType === 'Bot').length;
    if (actual !== count) failures.push('issue #' + key + ': ' + actual + ' bot comments, expected ' + count);
  }
  for (const [location, text] of Object.entries(expect.contents)) {
    const [branch = '', path = ''] = location.split(':');
    if (!gh.fileAt(branch, path)?.includes(text)) failures.push(location + ': does not contain ' + JSON.stringify(text));
  }
  for (const [key, types] of Object.entries(expect.events)) {
    const run = latest(Number(key));
    const journal = run ? state.listEvents({ runId: run.runId }).map((event) => event.type) : [];
    let position = 0;
    for (const type of journal) if (type === types[position]) position++;
    if (position < types.length) {
      failures.push('issue #' + key + ': missing event ' + types[position] + ' (in order) in [' + journal.join(', ') + ']');
    }
  }
  for (const [label, count] of Object.entries(expect.labelled)) {
    const actual = snapshot.issues.filter((issue) => issue.labels.includes(label)).length;
    if (actual !== count) failures.push('label ' + label + ': ' + actual + ' issues, expected ' + count);
  }
  for (const [name, expected] of Object.entries(expect.lots)) {
    const lot = state.latestLot(repoId, name);
    if (expected === null) {
      if (lot) failures.push('lot ' + name + ': unexpected v' + lot.version);
      continue;
    }
    if (!lot) {
      failures.push('lot ' + name + ': absent');
      continue;
    }
    if (expected.version !== undefined && lot.version !== expected.version) failures.push('lot ' + name + ': v' + lot.version + ', expected v' + expected.version);
    if (expected.status !== undefined && lot.status !== expected.status) failures.push('lot ' + name + ': ' + lot.status + ', expected ' + expected.status);
    if (expected.stories !== undefined && lot.stories.length !== expected.stories) {
      failures.push('lot ' + name + ': ' + lot.stories.length + ' stories, expected ' + expected.stories);
    }
    if (expected.merged) {
      const merged = runs.filter((run) => run.story?.lot === name && run.journalSha).map((run) => run.story!.key);
      if (merged.join() !== expected.merged.join()) failures.push('lot ' + name + ': merged [' + merged.join(', ') + '], expected [' + expected.merged.join(', ') + ']');
    }
    if (expected.issuesLinked) {
      const numbers = lot.stories.map((story) => story.issue);
      if (numbers.some((number) => number === undefined) || new Set(numbers).size !== numbers.length) {
        failures.push('lot ' + name + ': stories without a distinct issue');
      }
      for (const story of lot.stories) {
        const issue = snapshot.issues.find((item) => item.number === story.issue);
        const marked = story.action === 'reuse' || story.action === 'steering'
          || new RegExp('<!-- neon:lot:' + name + ':v\\d+:story:' + story.key + ' -->').test(issue?.body ?? '');
        if (!issue || !marked) failures.push('lot ' + name + ': ' + story.key + ' does not point at its issue');
      }
    }
  }
  const gates = state.listEvents().filter((event) => event.type === 'gate.decided' && (event.repoId === undefined || event.repoId === repoId));
  // Neon's own comments quote commands (`/neon execute …`, `/neon answer …`): they are never judged as commands.
  if (gates.some((event) => event.data.rule === 'command-syntax' && event.actor === 'github:' + simBotId)) failures.push('a Neon comment reached the command gate');
  for (const expected of expect.gates) {
    const found = gates.some((event) => event.data.rule === expected.rule && event.data.verdict === expected.verdict
      && (expected.issue === undefined || event.issueNumber === expected.issue));
    if (!found) failures.push('no gate ' + expected.rule + '=' + expected.verdict + (expected.issue ? ' on issue #' + expected.issue : ''));
  }
  const started = runs.flatMap((run) => state.listEvents({ runId: run.runId })).filter((event) => event.type === 'step.started');
  for (const [role, version] of Object.entries(expect.roleVersions)) {
    const versions = new Set(started.filter((event) => event.data.role === role).map((event) => String(event.data.roleVersion)));
    if (versions.size !== 1 || !versions.has(version)) failures.push('role ' + role + ': versions [' + [...versions].join(', ') + '], expected ' + version);
  }
  for (const [role, givers] of Object.entries(expect.givenBy)) {
    const actual = [...new Set(started.filter((event) => event.data.role === role).flatMap((event) => (event.data.inputs as { from?: string }[]).flatMap(({ from }) => from ?? [])))].sort();
    if (actual.join() !== [...givers].sort().join()) failures.push('role ' + role + ': given results of [' + actual.join(', ') + '], expected [' + givers.join(', ') + ']');
  }
  if (expect.sessions) {
    const { index, runs: files } = context.exported();
    const actual = index.sessions.map((session) => session.runs.map(({ profile }) => profile).join(' '));
    if (actual.join() !== expect.sessions.map((profiles) => profiles.join(' ')).join()) failures.push('exported sessions [' + actual.join(', ') + ']');
    const steps = files.flatMap((file) => file.steps);
    const ids = new Set(steps.map(({ attemptId }) => attemptId));
    for (const { attemptId, provider, prompt, received } of steps) {
      if (provider && !prompt) failures.push('exported step ' + attemptId + ': no prompt');
      if (received.some((input) => input.from !== undefined && !ids.has(input.attemptId ?? ''))) failures.push('exported step ' + attemptId + ': given something of an unknown step');
    }
  }
  if (expect.paused !== undefined && state.getControl().paused !== expect.paused) failures.push('paused: expected ' + expect.paused);
  if (expect.frozen !== undefined && context.frozen !== expect.frozen) failures.push('frozen: expected ' + expect.frozen);
  const heartbeat = context.alerts.heartbeats.at(-1)?.status;
  if (expect.heartbeat !== undefined && heartbeat !== expect.heartbeat) failures.push('heartbeat ' + heartbeat + ', expected ' + expect.heartbeat);
  if (expect.mails !== undefined && context.alerts.mails.length !== expect.mails) {
    failures.push(context.alerts.mails.length + ' mails, expected ' + expect.mails);
  }
  if (expect.noLeak.length) {
    const exports = [
      JSON.stringify(state.listEvents()),
      ...runs.flatMap((run) => {
        const trace = traceRun(state, run.runId, context.now);
        return [JSON.stringify(state.listArtifacts(run.runId)), JSON.stringify(trace), renderRunHtml(trace)];
      }),
      JSON.stringify(snapshot.comments.filter((comment) => comment.authorType === 'Bot')),
      JSON.stringify(snapshot.pulls),
      context.exported().text,
    ].join('\n');
    for (const secret of expect.noLeak) if (exports.includes(secret)) failures.push('leak: ' + JSON.stringify(secret) + ' found in an export or a Neon output');
  }
  return failures;
}
