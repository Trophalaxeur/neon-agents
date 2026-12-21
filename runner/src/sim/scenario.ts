// Scenario runner for `neon sim run`: a real Controller, State and GitCandidateWork against the simulated
// GitHub and the in-process worker, on a virtual clock. Steps are human actions and controller ticks;
// expectations are checked on the final simulated GitHub and on the Neon state.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Alerts } from '../alerts.js';
import { GitCandidateWork } from '../candidate.js';
import { parseControlConfig, type ControlConfig } from '../config.js';
import { SimulatedGithub, type SimSnapshot } from '../github-sim.js';
import { resume } from '../ops.js';
import { frozenMarker, State, type Run } from '../state.js';
import { renderRunHtml } from '../trace/html.js';
import { traceRun } from '../trace/projection.js';
import { Controller } from '../workflow.js';
import { InProcessWorker } from './worker.js';

export const maintainerId = 17;
const startTime = Date.parse('2027-01-04T09:00:00Z');
const pollMs = 60_000;
const idleTicks = 5;
const maxSettleTicks = 40;

const issueNumber = z.number().int().positive();
const issueKey = z.string().regex(/^[1-9]\d*$/);
const author = z.union([z.literal('maintainer'), z.literal('bot'), z.number().int().positive()]);
const botAuthorId = 49_000_001;
const runStatus = z.enum(['queued', 'running', 'waiting_input', 'waiting_quota', 'verifying', 'publishing', 'pr_open', 'blocked', 'closed']);

const expectationSchema = z.strictObject({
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
  /** Issue → event types that must appear in this order (other events may come between) in its latest run. */
  events: z.record(issueKey, z.array(z.string().min(1)).min(1)).default({}),
  /** Gate decisions that must be in the journal, with or without a run. */
  gates: z.array(z.strictObject({
    issue: issueNumber.optional(), rule: z.string().min(1), verdict: z.enum(['allowed', 'refused', 'deferred']),
  })).default([]),
  paused: z.boolean().optional(),
  frozen: z.boolean().optional(),
  heartbeat: z.enum(['up', 'down']).optional(),
  mails: z.number().int().nonnegative().optional(),
  /** Text that must appear in no export (journal, artifacts, trace JSON and HTML) and no Neon comment or PR. */
  noLeak: z.array(z.string().min(4)).default([]),
});

const stepSchema = z.union([
  z.strictObject({ issue: z.strictObject({ title: z.string().min(1), body: z.string() }) }),
  z.strictObject({ comment: z.strictObject({ issue: issueNumber, author, body: z.string().min(1) }) }),
  /** Edits the last comment posted by the scenario. */
  z.strictObject({ edit: z.strictObject({ body: z.string().min(1) }) }),
  z.strictObject({ tick: z.number().int().positive().max(100) }),
  z.strictObject({ settle: z.literal(true) }),
  z.strictObject({ restart: z.literal(true) }),
  z.strictObject({ fault: z.enum(['comment', 'pull', 'push']) }),
  z.strictObject({ merge: z.strictObject({ pr: issueNumber, squash: z.boolean().default(false) }) }),
  /** The operator runs `neon admin pause|resume`. */
  z.strictObject({ admin: z.enum(['pause', 'resume']) }),
  /** The controller's state becomes read-only (every write fails) or writable again. */
  z.strictObject({ storage: z.enum(['readonly', 'writable']) }),
  /** Expectations checked at this point of the scenario. */
  z.strictObject({ check: expectationSchema }),
]);

export const scenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  covers: z.array(z.string()).default([]),
  seed: z.string().regex(/^[a-z0-9-]+$/).default('recette'),
  issueNumbers: z.array(issueNumber).min(1).max(10).default([1, 2, 3]),
  steps: z.array(stepSchema).min(1),
  expect: expectationSchema,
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

export async function runScenario(scenario: Scenario, fixtures = fixturesDir): Promise<ScenarioReport> {
  const root = mkdtempSync(join(tmpdir(), 'neon-scenario-'));
  const repo = { owner: 'neon-sim', name: 'shelf', id: 4242 };
  const simPath = join(root, 'github');
  let time = startTime;
  const now = () => time;
  const baseSha = SimulatedGithub.init(simPath, repo, join(fixtures, scenario.seed));
  const gh = new SimulatedGithub(simPath, now);
  const config: ControlConfig = parseControlConfig({
    mode: 'sim', simPath, statePath: join(root, 'state.sqlite3'), spoolPath: join(root, 'spool'),
    workspacePath: join(root, 'workspace'), workerSocket: join(root, 'worker.sock'), pollMs,
    projects: [{ ...repo, baseRef: 'main', policySha: baseSha, issueNumbers: scenario.issueNumbers,
      actorIds: [maintainerId], publish: true }],
  });
  mkdirSync(config.spoolPath, { mode: 0o750 });
  mkdirSync(config.workspacePath, { mode: 0o700 });
  const worker = new InProcessWorker(config.spoolPath);
  const work = new GitCandidateWork(gh, config.workspacePath, config.spoolPath);
  const events: Record<string, unknown>[] = [];
  const alertLog: ScenarioReport['alerts'] = { heartbeats: [], mails: [] };
  const alerts: Alerts = {
    heartbeat: async (status, message) => { alertLog.heartbeats.push({ status, message }); },
    mail: async (subject) => { alertLog.mails.push(subject); },
  };
  let state = new State(config.statePath);
  const controller = () => new Controller(config, state, gh, (request) => worker.handle(request), work,
    (event, fields) => { events.push({ at: new Date(time).toISOString(), event, ...fields }); }, now, alerts);
  let control = controller();
  let ticks = 0;
  const reopen = (readOnly: boolean) => {
    state.close();
    state = new State(config.statePath, { readOnly });
    control = controller();
  };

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
  const verify = (expect: Expectation) => check(expect, {
    gh, state, baseSha, alerts: alertLog, frozen: existsSync(frozenMarker(config.statePath)), now: time,
  });

  try {
    await tick(); // Activation: commands older than the controller's activation are ignored.
    const failures: string[] = [];
    let lastComment: number | undefined;
    for (const [index, step] of scenario.steps.entries()) {
      if ('issue' in step) gh.createIssue(step.issue.title, step.issue.body);
      else if ('comment' in step) {
        const { issue, author: by, body } = step.comment;
        lastComment = (by === 'bot' ? gh.comment(issue, botAuthorId, body, 'Bot')
          : gh.comment(issue, by === 'maintainer' ? maintainerId : by, body)).id;
      } else if ('edit' in step) {
        if (lastComment === undefined) throw new Error('edit: no comment posted yet');
        gh.editComment(lastComment, step.edit.body);
      } else if ('tick' in step) for (let count = 0; count < step.tick; count++) await tick();
      else if ('settle' in step) await settle();
      else if ('restart' in step) reopen(false);
      else if ('fault' in step) gh.armFault(step.fault);
      else if ('admin' in step) {
        if (step.admin === 'pause') state.setPaused(true, time, 'operator', 'scenario pause', repo.id);
        else resume(state, config.statePath, repo.id, 'scenario resume', time);
      } else if ('storage' in step) reopen(step.storage === 'readonly');
      else if ('check' in step) failures.push(...verify(step.check).map((failure) => 'step ' + (index + 1) + ': ' + failure));
      else gh.merge(step.merge.pr, step.merge.squash);
      time += 1000;
    }
    failures.push(...verify(scenario.expect));
    const snapshot = gh.snapshot();
    const runs = state.listRuns();
    return {
      id: scenario.id, title: scenario.title, ticks, baseSha, failures, passed: failures.length === 0,
      runs: runs.map((run) => ({ issue: run.issueNumber, runId: run.runId, status: run.status, stage: run.stage,
        verifiedSha: run.verifiedSha, prNumber: run.prNumber })),
      github: { counters: snapshot.counters, branches: snapshot.branches,
        pulls: snapshot.pulls.map((pull) => ({ number: pull.number, head: pull.head, headSha: pull.headSha, state: pull.state })) },
      events, alerts: alertLog,
    };
  } finally {
    state.close();
    gh.close();
    rmSync(root, { recursive: true, force: true });
  }
}

interface CheckContext {
  gh: SimulatedGithub;
  state: State;
  baseSha: string;
  alerts: ScenarioReport['alerts'];
  frozen: boolean;
  now: number;
}

function check(expect: Expectation, context: CheckContext): string[] {
  const { gh, state, baseSha } = context;
  const snapshot = gh.snapshot();
  const runs = state.listRuns();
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
  const gates = state.listEvents().filter((event) => event.type === 'gate.decided');
  for (const expected of expect.gates) {
    const found = gates.some((event) => event.data.rule === expected.rule && event.data.verdict === expected.verdict
      && (expected.issue === undefined || event.issueNumber === expected.issue));
    if (!found) failures.push('no gate ' + expected.rule + '=' + expected.verdict + (expected.issue ? ' on issue #' + expected.issue : ''));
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
    ].join('\n');
    for (const secret of expect.noLeak) if (exports.includes(secret)) failures.push('leak: ' + JSON.stringify(secret) + ' found in an export or a Neon output');
  }
  return failures;
}
