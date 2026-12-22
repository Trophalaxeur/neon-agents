// Lot preparation lifecycle, homemade around the prepare graph ("the graph computes, Marcel acts and waits").
// `/neon start` on a steering issue queues a run; dispatch opens a graph thread and drives it in the
// background; the outcome is recorded once, in one transaction with its gates, budget reservations, lot
// manifest and outbox effects; the effects create or update the story issues, then post the preview.
// Agent turns inside the graph are attempts with deterministic ids, so a restart adopts or retries them.
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { CandidateWork, ReadMaterial } from './candidate.js';
import type { ControlConfig, Project } from './config.js';
import { NodeSqliteSaver } from './graphs/checkpointer.js';
import {
  buildPrepareGraph, prepareThreadStarted, runPrepare,
  type PrepareBrief, type PrepareOutcome, type PreparePorts, type RoleResult,
} from './graphs/prepare.js';
import { GitHubTransportError, type GitHubPort, type Issue } from './github.js';
import type { GateDecision } from './guards.js';
import { planLot, previewBody, singleLot } from './lot.js';
import { parseOutput, type ReadOutputId } from './outputs.js';
import { redact } from './redact.js';
import { buildPrompt, resolveRole, type ResolvedRole, type Role } from './roles.js';
import { selectRoute } from './routing.js';
import type { Attempt, Effect, EventInput, EventType, Lot, LotStory, Provider, Run, State } from './state.js';
import type { WorkerRequest, WorkerResponse } from './worker/index.js';

type Worker = (request: WorkerRequest) => Promise<WorkerResponse>;
type FinishedResult = Extract<WorkerResponse, { state: 'finished' }>['result'];
type ReadRole = 'triage' | 'planner' | 'proportionality';

export const prepareProfile = 'prepare';
const threadStage = 'prepare';
const minute = 60_000;
const day = 24 * 60 * minute;
/** Failed turns (lost, transient or invalid output) of one call before the preparation is blocked. */
const maxFailures = 3;
/** Drive failures (worker or GitHub unavailable, a bug) of one thread before the run is blocked. */
const maxDriveFailures = 3;
const maxQuestions = 3;
const workerPollMs = 5000;
const maxPrompt = 120_000;

export interface FlowContext {
  cfg: ControlConfig;
  state: State;
  gh: GitHubPort;
  worker: Worker;
  work: CandidateWork;
  roles: Map<string, Role>;
  now: () => number;
  log: (event: string, fields?: Record<string, unknown>) => void;
  pause: (ms: number) => Promise<void>;
  saver?: BaseCheckpointSaver;
  event(type: EventType, run: Run | undefined, fields?: Partial<EventInput>): void;
  gate(decision: GateDecision, run: Run | undefined, fields?: Partial<EventInput>): void;
  effect(run: Run, actionKey: string, type: string, payload?: Record<string, unknown>): void;
  block(run: Run, reason: string): void;
  /** Handles a failure of the state itself (freeze and alert); false for any other error. */
  storageFailed(error: unknown): Promise<boolean>;
}

/** A provider is held until its quota window resets: the thread waits, the run is not blocked. */
export class ProviderHeld extends Error {
  constructor(readonly provider: Provider, readonly until: number) {
    super(provider + ' held until ' + new Date(until).toISOString());
  }
}

function text(value: string, max: number): string {
  return redact(value).replace(/[\x00-\x1f\x7f]/g, ' ').replaceAll('@', '＠').trim().slice(0, max);
}

export function storyEffectKey(story: LotStory): string | undefined {
  if (story.action === 'create') return 'issue-' + story.key;
  if (story.action === 'update') return 'issue-update-' + story.key;
  return undefined;
}

export class PrepareFlow {
  private readonly drives = new Map<string, Promise<void>>();
  private saver?: BaseCheckpointSaver;

  constructor(private readonly ctx: FlowContext) {}

  steering(project: Project, issueNumber: number): Project['steeringIssues'][number] | undefined {
    return project.steeringIssues.find((item) => item.number === issueNumber);
  }

  newRun(project: Project, issue: Issue, baseSha: string): Run {
    const steering = this.steering(project, issue.number);
    if (!steering) throw new Error('Not a steering issue');
    const at = this.ctx.now();
    return {
      runId: randomUUID(), repoId: project.id, issueNumber: issue.number, profile: prepareProfile, stage: 'triage', status: 'queued',
      baseRef: project.baseRef, baseSha, specificationsRef: project.policySha, promptVersion: 'prepare-1',
      branch: 'neon/lot/' + steering.lot, brief: { title: issue.title.slice(0, 256), body: issue.body.slice(0, 12_000) },
      createdAt: at, updatedAt: at,
    };
  }

  /** Starts queued preparations and resumes the interrupted ones: restart, provider hold, failed drive. */
  dispatch(project: Project): void {
    for (const run of this.ctx.state.listRuns(['queued', 'preparing', 'waiting_quota'])) {
      if (run.repoId !== project.id || run.profile !== prepareProfile || this.drives.has(run.runId)) continue;
      if (run.nextAt !== undefined && run.nextAt > this.ctx.now()) continue;
      if (run.status === 'queued') this.begin(run);
      else if (!this.openThread(run.runId)) continue;
      else if (run.status === 'waiting_quota' || run.nextAt !== undefined) {
        this.ctx.state.tx(() => {
          this.ctx.state.saveRun({ ...run, status: 'preparing', nextAt: undefined, updatedAt: this.ctx.now() });
          this.ctx.event('run.resumed', run, { data: { cause: run.status === 'waiting_quota' ? 'quota-available' : 'retry-due' } });
        });
      }
      this.launch(project, run.runId);
    }
  }

  /** Resolves once every drive started so far, and those they lead to, have ended. */
  async settle(): Promise<void> {
    while (this.drives.size) await Promise.all([...this.drives.values()]);
  }

  private checkpointer(): BaseCheckpointSaver {
    this.saver ??= this.ctx.saver ?? new NodeSqliteSaver(join(dirname(this.ctx.cfg.statePath), 'graphs.sqlite3'));
    return this.saver;
  }

  private threads(runId: string): Attempt[] {
    return this.ctx.state.listAttempts(runId).filter((attempt) => attempt.stage === threadStage && attempt.parentId === undefined);
  }

  private openThread(runId: string): Attempt | undefined {
    return this.threads(runId).find((attempt) => attempt.endedAt === undefined);
  }

  private requireRun(runId: string): Run {
    const run = this.ctx.state.getRun(runId);
    if (!run) throw new Error('Unknown run ' + runId);
    return run;
  }

  private begin(run: Run): void {
    const attemptId = run.runId + '-p' + (this.threads(run.runId).length + 1);
    const at = this.ctx.now();
    this.ctx.state.tx(() => {
      this.ctx.state.saveRun({ ...run, stage: threadStage, status: 'preparing', nextAt: undefined, updatedAt: at });
      this.ctx.state.addAttempt({ attemptId, runId: run.runId, stage: threadStage, startedAt: at });
      this.ctx.event('step.started', run, { stepId: threadStage, attemptId, data: { role: 'prepare-graph', graph: 'prepare' } });
    });
  }

  private launch(project: Project, runId: string): void {
    const drive = this.drive(project, runId)
      .catch((error: unknown) => this.failed(runId, error))
      .catch((error: unknown) => this.ctx.log('prepare_drive_unrecorded', { runId, error: error instanceof Error ? error.message : 'unknown' }))
      .finally(() => this.drives.delete(runId));
    this.drives.set(runId, drive);
  }

  private async drive(project: Project, runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const thread = this.openThread(runId);
    if (!thread || !run.baseSha) return;
    let material: ReadMaterial;
    try {
      material = await this.ctx.work.prepareRead(project, runId, run.baseSha);
    } catch (error) {
      if (error instanceof GitHubTransportError) throw error;
      this.record(project, runId, thread, { kind: 'blocked', stage: 'inputs', reason: 'Could not read the repository contract v2 and its roles at the policy commit.' });
      return;
    }
    const graph = buildPrepareGraph(this.ports(project, run, thread.attemptId, material), this.checkpointer());
    const brief = await prepareThreadStarted(graph, thread.attemptId) ? undefined : await this.brief(project, run, material);
    const outcome = await runPrepare(graph, thread.attemptId, brief);
    this.record(project, runId, thread, outcome);
  }

  private async failed(runId: string, error: unknown): Promise<void> {
    if (await this.ctx.storageFailed(error)) return;
    if (error instanceof Error && error.name === 'AbortError') {
      // The controller is stopping: the thread stays open and resumes from its checkpoint after the restart.
      this.ctx.log('prepare_drive_stopped', { runId });
      return;
    }
    const run = this.requireRun(runId);
    const thread = this.openThread(runId);
    if (!thread) return;
    const at = this.ctx.now();
    if (error instanceof ProviderHeld) {
      this.ctx.state.tx(() => {
        this.ctx.state.saveRun({ ...run, status: 'waiting_quota', nextAt: error.until, updatedAt: at });
        this.ctx.event('run.waiting', run, { stepId: run.stage, data: { reason: 'quota', provider: error.provider, until: error.until } });
      });
      return;
    }
    const failures = (thread.failures ?? 0) + 1;
    this.ctx.log('prepare_drive_failed', { runId, failures, error: error instanceof Error ? error.message.slice(0, 300) : 'unknown' });
    this.ctx.state.tx(() => {
      if (failures >= maxDriveFailures) {
        this.ctx.state.saveAttempt({ ...thread, endedAt: at, outcome: 'failed' });
        this.ctx.block(run, 'The preparation failed ' + failures + ' times; see the controller journal.');
        return;
      }
      const nextAt = at + minute * 2 ** (failures - 1);
      this.ctx.state.saveAttempt({ ...thread, nextAt, failures });
      this.ctx.state.saveRun({ ...run, nextAt, updatedAt: at });
      this.ctx.event('run.waiting', run, { stepId: run.stage, data: { reason: 'retry', cause: 'drive-failed', retries: failures, until: nextAt } });
    });
  }

  private async brief(project: Project, run: Run, material: ReadMaterial): Promise<PrepareBrief> {
    const steering = this.steering(project, run.issueNumber)!;
    const { stories, refs } = material.contract;
    const listed = stories.source === 'issues' ? await this.ctx.gh.listIssuesByLabel(project, stories.label) : [];
    const issues = listed.filter((issue) => issue.state === 'open' && !issue.isPullRequest && issue.number !== run.issueNumber)
      .slice(0, 30).map((issue) => ({ number: issue.number, title: issue.title.slice(0, 200), body: issue.body.slice(0, 1500), labels: issue.labels.slice(0, 10) }));
    const answers = this.ctx.state.listQuestions(run.runId).filter((question) => question.answer !== undefined)
      .map(({ questionId, text: question, answer }) => ({ questionId, question, answer: answer! }));
    return {
      runId: run.runId, lot: steering.lot, steering: { number: run.issueNumber, title: run.brief.title, body: run.brief.body },
      answers, stories, refs, issues, budgets: project.budgets,
    };
  }

  private ports(project: Project, run: Run, thread: string, material: ReadMaterial): PreparePorts {
    const call = <T>(name: ReadRole, key: string, input: Record<string, unknown>) =>
      this.call(project, run, thread, material, name, key, input) as Promise<RoleResult<T>>;
    return {
      triage: (key, input) => call('triage', key, input),
      planner: (key, input) => call('planner', key, input),
      proportionality: (key, input) => call('proportionality', key, input),
      pathExists: (path) => this.ctx.work.pathExists(run.runId, run.baseSha!, path),
    };
  }

  /** One agent call of the graph: adopts a turn started before a restart, retries lost or invalid turns. */
  private async call(project: Project, run: Run, thread: string, material: ReadMaterial, name: ReadRole, key: string,
    input: Record<string, unknown>): Promise<RoleResult<unknown>> {
    const extension = material.projectRoles[name];
    const role = resolveRole(this.ctx.roles, name, extension === undefined ? undefined : { text: extension, policySha: project.policySha });
    const output = role.header.output as ReadOutputId;
    const prefix = thread + '-' + key.replace(':', '-') + '-';
    let failures = 0;
    for (let index = 1; ; index++) {
      const attemptId = prefix + index;
      let attempt = this.ctx.state.getAttempt(attemptId);
      let fresh = false;
      if (!attempt) {
        if (failures >= maxFailures) return { kind: 'blocked', reason: 'The ' + name + ' agent failed ' + failures + ' times in a row.' };
        const started = await this.start(project, run, thread, material, role, output, attemptId, input, failures);
        if ('blocked' in started) return { kind: 'blocked', reason: started.blocked };
        attempt = started.attempt;
      }
      if (attempt.endedAt === undefined) {
        attempt = this.finish(run, role, output, attempt, await this.awaitWorker(run, attempt));
        fresh = true;
      }
      if (attempt.outcome === 'output') return { kind: 'output', value: this.outputOf(run.runId, attemptId) };
      if (attempt.outcome === 'quota') {
        if (fresh) throw new ProviderHeld(attempt.provider ?? 'codex', this.ctx.state.providerHold(attempt.provider ?? 'codex')?.until ?? this.ctx.now() + 30 * minute);
        continue;
      }
      if (['retry', 'interrupted', 'invalid_output'].includes(attempt.outcome ?? '')) {
        failures++;
        continue;
      }
      return { kind: 'blocked', reason: 'The ' + name + ' agent stopped with ' + attempt.outcome + '.' };
    }
  }

  private held(provider: Provider): number | undefined {
    const until = this.ctx.state.providerHold(provider)?.until;
    return until && until > this.ctx.now() ? until : undefined;
  }

  private async start(project: Project, run: Run, thread: string, material: ReadMaterial, role: ResolvedRole, output: ReadOutputId,
    attemptId: string, input: Record<string, unknown>, retries: number): Promise<{ attempt: Attempt } | { blocked: string }> {
    const name = role.header.name;
    const route = selectRoute(role, { retries }, this.ctx.cfg, material.contract.models[name]);
    const until = this.held(route.provider);
    if (until) throw new ProviderHeld(route.provider, until);
    const prompt = buildPrompt(role, input);
    if (prompt.length > maxPrompt) return { blocked: 'The ' + name + ' brief exceeds the prompt limit (' + prompt.length + ' characters).' };
    const inputs = [
      { type: 'steering', ref: '#' + run.issueNumber }, { type: 'base', ref: String(run.baseSha) }, { type: 'contract', ref: project.policySha },
      ...this.ctx.state.listQuestions(run.runId).filter((question) => question.answer !== undefined).map((question) => ({ type: 'answer', ref: question.questionId })),
      ...(Array.isArray(input.issues) && input.issues.length ? [{ type: 'issues', ref: input.issues.length + ' listed' }] : []),
    ];
    let attempt: Attempt | undefined;
    for (;;) {
      attempt = this.ctx.state.tx(() => {
        const slot = this.ctx.state.freeSlot('read', this.ctx.cfg.workerSlots.read);
        if (!slot) return undefined;
        const added: Attempt = { attemptId, runId: run.runId, stage: name, provider: route.provider, startedAt: this.ctx.now(), slot, parentId: thread };
        this.ctx.state.addAttempt(added);
        this.ctx.event('route.selected', run, { stepId: name, attemptId, data: {
          role: name, provider: route.provider, model: route.model ?? 'provider-default', effort: route.effort ?? 'provider-default', rule: route.rule,
        } });
        this.ctx.event('step.started', run, { stepId: name, attemptId, actor: 'role:' + name, data: {
          role: name, roleVersion: role.version, persona: role.header.persona, provider: route.provider, inputs,
        } });
        return added;
      });
      if (attempt) break;
      await this.ctx.pause(workerPollMs);
    }
    const response = await this.ctx.worker({
      op: 'start', runId: run.runId, attemptId, provider: route.provider, baseSha: run.baseSha!, prompt, output,
      ...(route.model ? { model: route.model } : {}), ...(route.effort ? { effort: route.effort } : {}),
    });
    if (!response.ok) this.ctx.log('worker_start_unconfirmed', { runId: run.runId, attemptId });
    return { attempt };
  }

  private async awaitWorker(run: Run, attempt: Attempt): Promise<FinishedResult | undefined> {
    for (;;) {
      const response = await this.ctx.worker({ op: 'status', runId: run.runId, attemptId: attempt.attemptId });
      if (!response.ok || !('state' in response)) throw new Error('Worker status unavailable');
      if (response.state === 'running') {
        await this.ctx.pause(workerPollMs);
        continue;
      }
      return response.state === 'finished' ? response.result : undefined;
    }
  }

  private finish(run: Run, role: ResolvedRole, output: ReadOutputId, attempt: Attempt, result: FinishedResult | undefined): Attempt {
    const name = role.header.name;
    const at = this.ctx.now();
    let outcome: string = result?.outcome ?? 'interrupted';
    let content: unknown;
    let error: string | undefined;
    if (outcome === 'verification') outcome = 'invalid_output';
    if (result && result.outcome === 'output') {
      const parsed = parseOutput(output, result.output);
      if (parsed.ok) content = parsed.value;
      else {
        outcome = 'invalid_output';
        error = parsed.error;
      }
    }
    const provider = result && 'usage' in result ? result : undefined;
    return this.ctx.state.tx(() => {
      const current = this.ctx.state.getAttempt(attempt.attemptId)!;
      if (current.endedAt !== undefined) return current;
      const ended: Attempt = { ...attempt, endedAt: at, outcome, ...(provider?.sessionId ? { sessionId: provider.sessionId } : {}) };
      this.ctx.state.saveAttempt(ended);
      const artifacts = content === undefined ? [] : [this.ctx.state.addArtifact({
        runId: run.runId, stepId: name, attemptId: attempt.attemptId, role: name, roleVersion: role.version, schema: output, createdAt: at, content,
      })];
      if (outcome === 'quota' && attempt.provider) {
        const resetAt = provider?.resetAt;
        this.ctx.state.holdProvider(attempt.provider, resetAt && resetAt > at ? Math.min(resetAt, at + 30 * day) : at + 30 * minute, at);
      }
      this.ctx.event('step.finished', run, { stepId: name, attemptId: attempt.attemptId, actor: 'role:' + name, data: {
        outcome, provider: attempt.provider, durationMs: at - attempt.startedAt, artifacts,
        ...(provider?.usage ? { usage: provider.usage } : {}),
        ...(error ? { error } : {}),
        ...(outcome !== 'output' && provider?.message ? { message: text(provider.message, 500) } : {}),
      } });
      return ended;
    });
  }

  private outputOf(runId: string, attemptId: string): unknown {
    const artifact = this.ctx.state.listArtifacts(runId).find((item) => item.attemptId === attemptId);
    if (!artifact) throw new Error('The output of ' + attemptId + ' is missing from the artifacts');
    return artifact.content;
  }

  /** Records the graph outcome once: its gates, then the question, refusal, block or lot proposal. */
  private record(project: Project, runId: string, thread: Attempt, outcome: PrepareOutcome): void {
    const at = this.ctx.now();
    this.ctx.state.tx(() => {
      if (this.ctx.state.getAttempt(thread.attemptId)?.endedAt !== undefined) return;
      this.ctx.state.saveAttempt({ ...thread, endedAt: at, outcome: outcome.kind });
      const run = this.requireRun(runId);
      this.ctx.event('step.finished', run, { stepId: threadStage, attemptId: thread.attemptId, data: {
        outcome: outcome.kind, durationMs: at - thread.startedAt, ...('stage' in outcome ? { stage: outcome.stage } : {}),
      } });
      if ('gates' in outcome) for (const gate of outcome.gates) this.ctx.gate(gate, run, { stepId: 'gates' });
      const steering = this.steering(project, run.issueNumber)!;
      const identity = { repoId: run.repoId, lot: steering.lot, runId, createdAt: at, steeringIssue: run.issueNumber,
        version: (this.ctx.state.latestLot(run.repoId, steering.lot)?.version ?? 0) + 1 };
      switch (outcome.kind) {
        case 'needs_input': {
          const question = text(outcome.question, 1000);
          if (!question || this.ctx.state.listQuestions(runId).length >= maxQuestions) {
            this.ctx.block(run, 'No valid clarification is available within the question budget.');
            break;
          }
          const opened = this.ctx.state.openQuestion(runId, question, at);
          this.ctx.event('run.waiting', run, { stepId: outcome.stage, data: { reason: 'question', questionId: opened.questionId, question } });
          this.ctx.effect(run, 'question-' + opened.questionId, 'question', {
            id: opened.questionId, body: opened.questionId + ' · ' + question + '\n\nReply with `/neon answer ' + opened.questionId + ' <answer>`.',
          });
          break;
        }
        case 'blocked':
          this.ctx.block(run, 'The preparation stopped at ' + outcome.stage + ': ' + text(outcome.reason, 500));
          break;
        case 'refused': {
          const refusal = outcome.gates.find((gate) => gate.verdict === 'refused')!;
          this.ctx.block(run, 'The plan was refused (' + refusal.rule + '): ' + refusal.reason + ' No issue was written.');
          break;
        }
        case 'single':
          this.propose(run, singleLot(identity, outcome.triage.route as 'fix' | 'story', run.brief.title, outcome.triage.reason, outcome.triage.refs));
          break;
        case 'plan': {
          const lot = planLot(identity, outcome.plan.stories, outcome.plan.message);
          const budget = this.reserve(project, run, lot);
          this.ctx.gate(budget, run, { stepId: 'gates' });
          if (budget.verdict === 'refused') this.ctx.block(run, budget.reason + ' No issue was written.');
          else this.propose(run, lot);
        }
      }
    });
  }

  /** Reserves every issue creation of the lot in the rolling 24-hour budget, all or none. */
  private reserve(project: Project, run: Run, lot: Lot): GateDecision {
    const creates = lot.stories.filter((story) => story.action === 'create');
    const limit = project.budgets.issuesPer24h;
    const refusal = this.ctx.state.reserveBudgets(creates.map((story) => ({
      repoId: run.repoId, kind: 'issue', key: lot.lot + '@v' + lot.version + ':' + story.key, at: this.ctx.now(),
      lot: lot.lot, runId: run.runId, window: { ms: day, max: limit },
    })));
    if (refusal) {
      return { gate: 'budget', rule: 'issues-per-24h', verdict: 'refused', limit, counters: { creates: creates.length, inWindow: refusal.inWindow },
        reason: 'Creating ' + creates.length + ' issues would exceed ' + limit + ' issue creations in 24 hours (' + refusal.inWindow + ' already reserved).' };
    }
    return { gate: 'budget', rule: 'issues-per-24h', verdict: 'allowed', limit, counters: { creates: creates.length },
      reason: 'Issue creations reserved in the 24-hour budget.' };
  }

  private propose(run: Run, lot: Lot): void {
    this.ctx.state.addLot(lot);
    const proposing: Run = { ...run, stage: 'propose', status: 'proposing', updatedAt: this.ctx.now() };
    this.ctx.state.saveRun(proposing);
    const count = (action: LotStory['action']) => lot.stories.filter((story) => story.action === action).length;
    this.ctx.event('decision.recorded', proposing, { stepId: 'propose', data: {
      decision: 'propose', lot: lot.lot, version: lot.version, hash: lot.hash, route: lot.route,
      creates: count('create'), updates: count('update'), reuses: count('reuse'),
    } });
    let writes = 0;
    for (const story of lot.stories) {
      const actionKey = storyEffectKey(story);
      if (!actionKey) continue;
      writes++;
      this.ctx.effect(proposing, actionKey, story.action === 'create' ? 'issue' : 'issue-update', { key: story.key });
    }
    if (!writes) this.ctx.effect(proposing, 'preview', 'preview', { body: previewBody(lot) });
  }

  /** The lot and story an issue effect writes. */
  target(run: Run, key: string): { lot: Lot; story: LotStory } {
    const lot = this.ctx.state.lotOfRun(run.runId);
    const story = lot?.stories.find((item) => item.key === key);
    if (!lot || !story) throw new Error('Unknown lot story ' + key + ' for run ' + run.runId);
    return { lot, story };
  }

  /** Called in the transaction that confirms an effect of a preparation run. */
  effectDone(run: Run, effect: Effect, remoteId?: number): void {
    if (run.profile !== prepareProfile) return;
    const current = this.ctx.state.lotOfRun(run.runId);
    if (!current) return;
    if (effect.type === 'issue' || effect.type === 'issue-update') {
      const key = String(effect.payload.key);
      const lot = effect.type === 'issue'
        ? { ...current, stories: current.stories.map((story) => story.key === key ? { ...story, issue: remoteId } : story) }
        : current;
      if (effect.type === 'issue') {
        this.ctx.state.saveLot(lot);
        this.ctx.state.settleBudget(run.repoId, 'issue', lot.lot + '@v' + lot.version + ':' + key, 'confirmed');
      }
      const pending = lot.stories.some((story) => {
        const actionKey = storyEffectKey(story);
        return actionKey !== undefined && this.ctx.state.getEffect(run.runId, actionKey)?.status !== 'done';
      });
      if (!pending) this.ctx.effect(run, 'preview', 'preview', { body: previewBody(lot) });
    } else if (effect.type === 'preview') {
      this.ctx.state.saveLot({ ...current, status: 'proposed' });
      const waiting: Run = { ...run, stage: 'approval', status: 'waiting_approval', updatedAt: this.ctx.now() };
      this.ctx.state.saveRun(waiting);
      this.ctx.event('run.waiting', waiting, { stepId: 'approval', data: {
        reason: 'approval', lot: current.lot, version: current.version, hash: current.hash, comment: remoteId,
      } });
    }
  }
}
