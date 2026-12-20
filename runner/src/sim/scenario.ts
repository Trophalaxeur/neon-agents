// Scenario runner for `neon sim run`: a real Controller, State and GitCandidateWork against the simulated
// GitHub and the in-process worker, on a virtual clock. Steps are human actions and controller ticks;
// expectations are checked on the final simulated GitHub and on the Neon state.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { GitCandidateWork } from '../candidate.js';
import type { ControlConfig } from '../config.js';
import { SimulatedGithub, type SimSnapshot } from '../github-sim.js';
import { State, type Run } from '../state.js';
import { Controller } from '../workflow.js';
import { InProcessWorker } from './worker.js';

export const maintainerId = 17;
const startTime = Date.parse('2027-01-04T09:00:00Z');
const pollMs = 60_000;
const idleTicks = 5;
const maxSettleTicks = 40;

const issueNumber = z.number().int().positive();
const issueKey = z.string().regex(/^[1-9]\d*$/);
const author = z.union([z.literal('maintainer'), z.number().int().positive()]);
const runStatus = z.enum(['queued', 'running', 'waiting_input', 'waiting_quota', 'verifying', 'publishing', 'pr_open', 'blocked', 'closed']);

const stepSchema = z.union([
  z.strictObject({ issue: z.strictObject({ title: z.string().min(1), body: z.string() }) }),
  z.strictObject({ comment: z.strictObject({ issue: issueNumber, author, body: z.string().min(1) }) }),
  z.strictObject({ tick: z.number().int().positive().max(100) }),
  z.strictObject({ settle: z.literal(true) }),
  z.strictObject({ restart: z.literal(true) }),
  z.strictObject({ fault: z.enum(['comment', 'pull', 'push']) }),
  z.strictObject({ merge: z.strictObject({ pr: issueNumber, squash: z.boolean().default(false) }) }),
]);

export const scenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  covers: z.array(z.string()).default([]),
  seed: z.string().regex(/^[a-z0-9-]+$/).default('recette'),
  issueNumbers: z.array(issueNumber).min(1).max(10).default([1, 2, 3]),
  steps: z.array(stepSchema).min(1),
  expect: z.strictObject({
    runs: z.record(issueKey, z.strictObject({
      status: runStatus.optional(),
      question: z.string().regex(/^Q[1-9]\d*$/).optional(),
      prHeadVerified: z.literal(true).optional(),
    })).default({}),
    noRun: z.array(issueNumber).default([]),
    counters: z.strictObject({
      commentPosts: z.number().int().nonnegative(), pullCreates: z.number().int().nonnegative(),
      pushes: z.number().int().nonnegative(), labels: z.number().int().nonnegative(),
    }).partial().default({}),
    branches: z.record(z.string(), z.enum(['present', 'absent'])).default({}),
    mainUnchanged: z.literal(true).optional(),
    botComments: z.record(issueKey, z.number().int().nonnegative()).default({}),
    /** `<branch>:<path>` → text the file must contain on that branch. */
    contents: z.record(z.string().regex(/^[^:]+:[^:]+$/), z.string().min(1)).default({}),
  }),
});

export type Scenario = z.infer<typeof scenarioSchema>;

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

export async function runScenario(scenario: Scenario, fixtures = fixturesDir): Promise<ScenarioReport> {
  const root = mkdtempSync(join(tmpdir(), 'neon-scenario-'));
  const repo = { owner: 'neon-sim', name: 'shelf', id: 4242 };
  const simPath = join(root, 'github');
  let time = startTime;
  const now = () => time;
  const baseSha = SimulatedGithub.init(simPath, repo, join(fixtures, scenario.seed));
  const gh = new SimulatedGithub(simPath, now);
  const config: ControlConfig = {
    mode: 'sim', simPath, statePath: join(root, 'state.sqlite3'), spoolPath: join(root, 'spool'),
    workspacePath: join(root, 'workspace'), workerSocket: join(root, 'worker.sock'), pollMs,
    projects: [{ ...repo, baseRef: 'main', policySha: baseSha, issueNumbers: scenario.issueNumbers,
      actorIds: [maintainerId], publish: true }],
  };
  mkdirSync(config.spoolPath, { mode: 0o750 });
  mkdirSync(config.workspacePath, { mode: 0o700 });
  const worker = new InProcessWorker(config.spoolPath);
  const work = new GitCandidateWork(gh, config.workspacePath, config.spoolPath);
  const events: Record<string, unknown>[] = [];
  let state = new State(config.statePath);
  const controller = () => new Controller(config, state, gh, (request) => worker.handle(request), work,
    (event, fields) => { events.push({ at: new Date(time).toISOString(), event, ...fields }); }, now);
  let control = controller();
  let ticks = 0;

  const tick = async () => {
    try {
      await control.tick();
    } catch (error) {
      // The service logs a failed tick and keeps polling; the scenario does the same.
      events.push({ at: new Date(time).toISOString(), event: 'tick_failed', type: error instanceof Error ? error.name : 'unknown' });
    }
    ticks++;
    time += pollMs;
  };
  const fingerprint = () => JSON.stringify([gh.snapshot(), state.listRuns(), state.listAttempts(), state.listEffects(Number.MAX_SAFE_INTEGER)]);
  const settle = async () => {
    let idle = 0;
    for (let count = 0; idle < idleTicks; count++) {
      if (count >= maxSettleTicks) throw new Error('The scenario did not settle within ' + maxSettleTicks + ' ticks');
      const before = fingerprint();
      await tick();
      idle = fingerprint() === before ? idle + 1 : 0;
    }
  };

  try {
    await tick(); // Activation: commands older than the controller's activation are ignored.
    for (const step of scenario.steps) {
      if ('issue' in step) gh.createIssue(step.issue.title, step.issue.body);
      else if ('comment' in step) {
        gh.comment(step.comment.issue, step.comment.author === 'maintainer' ? maintainerId : step.comment.author, step.comment.body);
      } else if ('tick' in step) for (let index = 0; index < step.tick; index++) await tick();
      else if ('settle' in step) await settle();
      else if ('restart' in step) {
        state.close();
        state = new State(config.statePath);
        control = controller();
      } else if ('fault' in step) gh.armFault(step.fault);
      else gh.merge(step.merge.pr, step.merge.squash);
      time += 1000;
    }
    const snapshot = gh.snapshot();
    const runs = state.listRuns();
    const failures = check(scenario, snapshot, runs, baseSha);
    for (const [location, text] of Object.entries(scenario.expect.contents)) {
      const [branch = '', path = ''] = location.split(':');
      if (!gh.fileAt(branch, path)?.includes(text)) failures.push(location + ': does not contain ' + JSON.stringify(text));
    }
    return {
      id: scenario.id, title: scenario.title, ticks, baseSha, failures, passed: failures.length === 0,
      runs: runs.map((run) => ({ issue: run.issueNumber, runId: run.runId, status: run.status, stage: run.stage,
        verifiedSha: run.verifiedSha, prNumber: run.prNumber })),
      github: { counters: snapshot.counters, branches: snapshot.branches,
        pulls: snapshot.pulls.map((pull) => ({ number: pull.number, head: pull.head, headSha: pull.headSha, state: pull.state })) },
      events,
    };
  } finally {
    state.close();
    gh.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function check(scenario: Scenario, snapshot: SimSnapshot, runs: Run[], baseSha: string): string[] {
  const failures: string[] = [];
  const expect = scenario.expect;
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
    const actual = snapshot.counters[name as keyof SimSnapshot['counters']];
    if (actual !== value) failures.push('counter ' + name + ': ' + actual + ', expected ' + value);
  }
  for (const [branch, presence] of Object.entries(expect.branches)) {
    if ((snapshot.branches[branch] !== undefined) !== (presence === 'present')) failures.push('branch ' + branch + ': expected ' + presence);
  }
  if (expect.mainUnchanged && snapshot.branches.main !== baseSha) failures.push('main moved from the seed SHA');
  for (const [key, count] of Object.entries(expect.botComments)) {
    const actual = snapshot.comments.filter((comment) => comment.issueNumber === Number(key) && comment.authorType === 'Bot').length;
    if (actual !== count) failures.push('issue #' + key + ': ' + actual + ' bot comments, expected ' + count);
  }
  return failures;
}
