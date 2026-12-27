// What the lot flows share around a compute graph ("the graph computes, Marcel acts and waits"): a queued run
// opens a graph thread, driven in the background; its worker turns are attempts with deterministic ids, so a
// restart adopts or retries them; quota, shutdown and repeated failures have one path each.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { AppsRequest, AppsResponse } from './apps/protocol.js';
import type { CandidateWork, ReadMaterial } from './candidate.js';
import { isAutonomous, mayResearch, sha, steeringLot, type ControlConfig, type Project } from './config.js';
import { GitHubTransportError, integrationBranch, type GitHubPort } from './github.js';
import type { GateDecision } from './guards.js';
import type { App } from './look.js';
import { parseOutput, type ReadOutputId } from './outputs.js';
import type { Hypothesis, ProviderResult } from './providers/index.js';
import { redact } from './redact.js';
import type { Searched } from './research.js';
import { buildPrompt, personaOf, resolveRole, type Role } from './roles.js';
import { selectRoute, type RouteFacts } from './routing.js';
import { promptPath, type Attempt, type EventInput, type EventType, type Provider, type Run, type RunStatus, type SlotKind, type State } from './state.js';
import { voiceLines } from './voices.js';
import type { WorkerRequest, WorkerResponse } from './worker/index.js';

export type FinishedResult = Extract<WorkerResponse, { state: 'finished' }>['result'];

const minute = 60_000;
const day = 24 * 60 * minute;
/** Failed turns (lost, transient or invalid output) of one call before the thread is blocked. */
const maxFailures = 3;
/** Drive failures (worker or GitHub unavailable, a bug) of one thread before the run is blocked. */
const maxDriveFailures = 3;
const maxQuestions = 3;
const workerPollMs = 5000;
/** After a first refusal to start a turn, twice that after a second one: the worker restarts, or its places are taken. */
const refusedStartMs = 30_000;
const maxPrompt = 120_000;

export interface FlowContext {
  cfg: ControlConfig;
  /** The project of a run, or the front desk. */
  project(repoId: number): Project | undefined;
  state: State;
  gh: GitHubPort;
  worker: (request: WorkerRequest) => Promise<WorkerResponse>;
  work: CandidateWork;
  /** The test environment, when there is one. */
  apps?: (request: AppsRequest) => Promise<AppsResponse>;
  roles: Map<string, Role>;
  now: () => number;
  log: (event: string, fields?: Record<string, unknown>) => void;
  pause: (ms: number) => Promise<void>;
  /** One store for every graph thread, opened on first use. */
  checkpointer: () => BaseCheckpointSaver;
  event(type: EventType, run: Run | undefined, fields?: Partial<EventInput>): void;
  gate(decision: GateDecision, run: Run | undefined, fields?: Partial<EventInput>): void;
  effect(run: Run, actionKey: string, type: string, payload?: Record<string, unknown>): void;
  /** `rule` names the cause, for the resume that follows; `details` are lines for the comment only: what the agents say, logs. */
  block(run: Run, reason: string, rule?: string, details?: string[]): void;
  /** GitHub refuses what the run needs, several times in a row: `reason` says what. */
  blockRefused(run: Run, reason: string, rule: 'github-refused' | 'effect'): void;
  /** A heads-up mail with a link to the issue, sent once per key. */
  mail(run: Run, key: string, subject: string, body: string): void;
  hypotheses(run: Run, attempt: Attempt, hypotheses: Hypothesis[]): void;
  /**
   * Runs what concerns one request only: a refusal of GitHub holds that request, not the others, and `giveUp` gets the
   * reason once it came back for several passes. An outage goes through.
   */
  contained(key: string, operation: () => Promise<void>, giveUp: (reason: string) => void | Promise<void>): Promise<void>;
  /** Handles a failure of the state itself (freeze and alert); false for any other error. */
  storageFailed(error: unknown): Promise<boolean>;
}

/** A provider is held until its quota window resets: the thread waits, the run is not blocked. */
export class ProviderHeld extends Error {
  constructor(readonly provider: Provider, readonly until: number) {
    super(provider + ' held until ' + new Date(until).toISOString());
  }
}

export function plainText(value: string, max: number): string {
  return redact(value).replace(/[\x00-\x1f\x7f]/g, ' ').replaceAll('@', '＠').trim().slice(0, max);
}

export interface FlowShape {
  profile: string;
  /** Stage of the thread's own attempt. */
  stage: string;
  /** Letter of the thread ids: `<run id>-p1`. */
  letter: string;
  /** Run status while a thread is driven. */
  working: RunStatus;
  /** Role name of the thread in the journal. */
  role: string;
  /** What the thread does, for messages. */
  label: string;
}

interface TurnOpening {
  provider?: Provider;
  events: { type: EventType; data: Record<string, unknown> }[];
  request: WorkerRequest;
}

interface TurnClosing {
  outcome: string;
  content?: unknown;
  data?: Record<string, unknown>;
}

/** One worker turn of a graph node. */
export interface Turn {
  /** Unique within the thread; the try number follows it in the attempt id. */
  key: string;
  stage: string;
  slot: SlotKind;
  actor: string;
  /** For messages: `The dev agent`. */
  label: string;
  role: string;
  roleVersion: string;
  schema: string;
  /** Outcomes that end the call with a content; lost and transient ones are retried. */
  accepted: readonly string[];
  open(attemptId: string, failures: number): TurnOpening | { blocked: string };
  close(result: FinishedResult): TurnClosing;
  /** Runs in the transaction that records the end of the turn, hence once. */
  recorded?(attempt: Attempt, content: unknown): void;
}

export type TurnResult = { kind: 'done'; attempt: Attempt; content: unknown } | { kind: 'blocked'; reason: string };

/** What a turn starts from. `from` is the role that made it: the prompt then holds the result of that attempt. */
export interface TurnInput {
  type: string;
  ref: string;
  from?: string;
}

export interface RoleCall {
  name: string;
  key: string;
  input: Record<string, unknown>;
  inputs: TurnInput[];
  facts?: Omit<RouteFacts, 'retries'>;
  /** Earlier rounds of the same work: they count as retries for the route. */
  rounds?: number;
  /** Why a well-formed output cannot be used: the turn then runs again, like after a malformed one. `searched`: for a role that searches the web. */
  refuse?(content: unknown, searched?: Searched): string | undefined;
  /** Attempt that used the application: its pictures go with the prompt. */
  pictures?: string;
  /** Installed packages the agent finds in its checkout. */
  packages?: string;
  /** The dev role may answer `install`. */
  mayInstall?: boolean;
  /** Attempt whose provider session continues, when the route keeps its provider; a review never does. */
  resume?: Attempt;
}

/** What the repository of a run says about the roles that work in it. */
export interface RoleMaterial {
  contract: Pick<ReadMaterial['contract'], 'models' | 'packages'> & { app?: Pick<App, 'sources'> };
  projectRoles: ReadMaterial['projectRoles'];
}

/** Where the work of a lot starts: the integration branch, or the base branch until the first story creates it. */
export interface LotBase {
  ref: string;
  sha: string;
}

export async function lotBase(gh: GitHubPort, project: Project): Promise<LotBase> {
  for (const ref of [integrationBranch, project.baseRef]) {
    const head = await gh.branchSha(project, ref);
    if (head) return { ref, sha: sha.parse(head) };
  }
  throw new GitHubTransportError('read configured base');
}

export abstract class GraphFlow {
  private readonly drives = new Map<string, Promise<void>>();

  protected constructor(protected readonly ctx: FlowContext, private readonly shape: FlowShape) {}

  /** Runs one thread to its outcome and records it. */
  protected abstract drive(project: Project, run: Run, thread: Attempt): Promise<void>;

  /** Whether Neon decides by itself in the project of a run. */
  protected alone(run: Run): boolean {
    return isAutonomous(this.ctx.project(run.repoId));
  }

  steering(project: Project, issueNumber: number): Project['steeringIssues'][number] | undefined {
    return steeringLot(project, issueNumber);
  }

  /** Starts queued runs and resumes the interrupted ones: restart, provider hold, failed drive. */
  protected driveRuns(project: Project): void {
    for (const run of this.ctx.state.listRuns(['queued', this.shape.working, 'waiting_quota'])) {
      if (run.repoId !== project.id || run.profile !== this.shape.profile || this.drives.has(run.runId)) continue;
      if (run.nextAt !== undefined && run.nextAt > this.ctx.now()) continue;
      if (run.status === 'queued') this.begin(run);
      else if (!this.openThread(run.runId)) continue;
      else if (run.status === 'waiting_quota' || run.nextAt !== undefined) {
        this.ctx.state.tx(() => {
          this.ctx.state.saveRun({ ...run, status: this.shape.working, nextAt: undefined, updatedAt: this.ctx.now() });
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

  private threads(runId: string): Attempt[] {
    return this.ctx.state.listAttempts(runId).filter((attempt) => attempt.stage === this.shape.stage && attempt.parentId === undefined);
  }

  protected driving(runId: string): boolean {
    return this.drives.has(runId);
  }

  protected openThread(runId: string): Attempt | undefined {
    return this.threads(runId).find((attempt) => attempt.endedAt === undefined);
  }

  protected requireRun(runId: string): Run {
    const run = this.ctx.state.getRun(runId);
    if (!run) throw new Error('Unknown run ' + runId);
    return run;
  }

  private begin(run: Run): void {
    const { stage, letter, working, role } = this.shape;
    const attemptId = run.runId + '-' + letter + (this.threads(run.runId).length + 1);
    const at = this.ctx.now();
    this.ctx.state.tx(() => {
      this.ctx.state.saveRun({ ...run, stage, status: working, nextAt: undefined, updatedAt: at });
      this.ctx.state.addAttempt({ attemptId, runId: run.runId, stage, startedAt: at });
      this.ctx.event('step.started', run, { stepId: stage, attemptId, data: { role, graph: stage } });
    });
  }

  protected launch(project: Project, runId: string): void {
    const drive = this.driveOpen(project, runId)
      .catch((error: unknown) => this.failed(runId, error))
      .catch((error: unknown) => this.ctx.log(this.shape.stage + '_drive_unrecorded', { runId, error: error instanceof Error ? error.message : 'unknown' }))
      .finally(() => this.drives.delete(runId));
    this.drives.set(runId, drive);
  }

  private async driveOpen(project: Project, runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const thread = this.openThread(runId);
    if (thread && run.baseSha) await this.drive(project, run, thread);
  }

  private async failed(runId: string, error: unknown): Promise<void> {
    if (await this.ctx.storageFailed(error)) return;
    const { stage, label } = this.shape;
    if (error instanceof Error && error.name === 'AbortError') {
      // The controller is stopping: the thread stays open and resumes from its checkpoint after the restart.
      this.ctx.log(stage + '_drive_stopped', { runId });
      return;
    }
    const run = this.requireRun(runId);
    const thread = this.openThread(runId);
    if (!thread) return;
    const at = this.ctx.now();
    if (error instanceof ProviderHeld) {
      this.ctx.state.tx(() => this.held(run, thread, error));
      return;
    }
    const failures = (thread.failures ?? 0) + 1;
    this.ctx.log(stage + '_drive_failed', { runId, failures, error: error instanceof Error ? error.message.slice(0, 300) : 'unknown' });
    this.ctx.state.tx(() => {
      if (failures >= maxDriveFailures) {
        this.ctx.state.saveAttempt({ ...thread, endedAt: at, outcome: 'failed' });
        this.gaveUp(run, thread, 'The ' + label + ' failed ' + failures + ' times; see the controller journal.');
        return;
      }
      this.retryAt(run, { ...thread, failures }, at + minute * 2 ** (failures - 1));
    });
  }

  // What a thread that cannot go on does to its run. Called in a transaction.

  protected held(run: Run, _thread: Attempt, { provider, until }: ProviderHeld): void {
    this.ctx.state.saveRun({ ...run, status: 'waiting_quota', nextAt: until, updatedAt: this.ctx.now() });
    this.ctx.event('run.waiting', run, { stepId: run.stage, data: { reason: 'quota', provider, until } });
  }

  protected retryAt(run: Run, thread: Attempt, nextAt: number): void {
    this.ctx.state.saveAttempt({ ...thread, nextAt });
    this.ctx.state.saveRun({ ...run, nextAt, updatedAt: this.ctx.now() });
    this.ctx.event('run.waiting', run, { stepId: run.stage, data: { reason: 'retry', cause: 'drive-failed', retries: thread.failures, until: nextAt } });
  }

  protected gaveUp(run: Run, _thread: Attempt, reason: string): void {
    this.ctx.block(run, reason);
  }

  protected persona(role: string): string {
    return personaOf(this.ctx.roles, role) ?? 'Neon';
  }

  /** How a comment names the agent that holds a role. */
  speaker(role: string): string {
    const persona = personaOf(this.ctx.roles, role);
    return persona ? '**' + persona + '** (' + role + ')' : 'Neon';
  }

  /** What each agent of the last thread of the run says, by its last turn there; empty when only checks ran. */
  voices(run: Run): string[] {
    const thread = this.threads(run.runId).at(-1);
    const last = new Map<string, Attempt>();
    for (const attempt of this.ctx.state.listAttempts(run.runId)) {
      if (!thread || attempt.parentId !== thread.attemptId || !attempt.provider) continue;
      last.delete(attempt.stage);
      last.set(attempt.stage, attempt);
    }
    const artifacts = this.ctx.state.listArtifacts(run.runId);
    return voiceLines([...last].map(([role, { attemptId }]) => {
      const artifact = artifacts.find((item) => item.attemptId === attemptId);
      return { persona: personaOf(this.ctx.roles, role) ?? role, role, schema: artifact?.schema, content: artifact?.content };
    }));
  }

  /** The run and the runs it replaces, oldest first. */
  protected chain(run: Run): Run[] {
    return [...(run.resumedFrom ? this.chain(this.requireRun(run.resumedFrom)) : []), run];
  }

  /** The last result of each of these stages of a run, as what a later turn is given; a stage that did not run gives nothing. */
  protected given(runId: string, ...stages: string[]): TurnInput[] {
    const artifacts = this.ctx.state.listArtifacts(runId);
    return stages.flatMap((stage) => {
      const artifact = artifacts.findLast((item) => item.stepId === stage && item.attemptId !== undefined);
      return artifact ? [{ type: artifact.schema, ref: artifact.attemptId!, from: stage }] : [];
    });
  }

  /** What the maintainer already answered, oldest first: every agent turn gets it, so that nothing is asked twice. */
  answers(run: Run): { questionId: string; question: string; answer: string }[] {
    return this.answered(this.chain(run));
  }

  protected answered(runs: Run[]): { questionId: string; question: string; answer: string }[] {
    return runs.flatMap(({ runId }) => this.ctx.state.listQuestions(runId)).flatMap(({ questionId, text, answer }) =>
      answer === undefined ? [] : [{ questionId, question: text, answer }]);
  }

  /** Ends the thread in the transaction that records its outcome; false when it was recorded before. */
  protected endThread(run: Run, thread: Attempt, outcome: string, data: Record<string, unknown> = {}): boolean {
    if (this.ctx.state.getAttempt(thread.attemptId)?.endedAt !== undefined) return false;
    const at = this.ctx.now();
    this.ctx.state.saveAttempt({ ...thread, endedAt: at, outcome });
    this.ctx.event('step.finished', run, { stepId: this.shape.stage, attemptId: thread.attemptId, data: {
      outcome, durationMs: at - thread.startedAt, ...data,
    } });
    return true;
  }

  /** Opens `Q<n>` on the steering issue, or blocks the run when its question budget is spent. */
  protected ask(run: Run, stage: string, message: string): void {
    const question = plainText(message, 2000);
    if (!question || this.ctx.state.listQuestions(run.runId).length >= maxQuestions) {
      this.ctx.block(run, 'No valid clarification is available within the question budget.');
      return;
    }
    const opened = this.ctx.state.openQuestion(run.runId, question, this.ctx.now());
    this.ctx.event('run.waiting', run, { stepId: stage, data: { reason: 'question', questionId: opened.questionId, question } });
    const alone = this.alone(run);
    const answer = '`/neon answer ' + opened.questionId + ' <answer>`';
    this.ctx.effect(run, 'question-' + opened.questionId, 'question', {
      id: opened.questionId, body: opened.questionId + ' · ' + question + '\n\nAsked by ' + this.speaker(stage) + '. ' + (alone
        ? this.speaker('user') + ' answers in a few minutes, or leaves it to you if it is critical.\n\n**Next**: nothing to do. To answer yourself, comment ' + answer + ' before that.'
        : 'Nothing goes on before your answer.\n\n**Next**: comment ' + answer + '.'),
    });
    if (!alone) this.ctx.mail(run, opened.questionId, opened.questionId + ' needs your answer', question);
  }

  /** One worker turn: adopts one started before a restart, retries the lost, transient or invalid ones. */
  protected async turn(run: Run, thread: Attempt, turn: Turn): Promise<TurnResult> {
    const prefix = thread.attemptId + '-' + turn.key + '-';
    let failures = 0;
    for (let index = 1; ; index++) {
      const attemptId = prefix + index;
      let attempt = this.ctx.state.getAttempt(attemptId);
      let fresh = false;
      if (!attempt) {
        if (failures >= maxFailures) return { kind: 'blocked', reason: turn.label + ' failed ' + failures + ' times in a row.' };
        const started = await this.startTurn(run, thread, turn, attemptId, failures);
        if ('blocked' in started) return { kind: 'blocked', reason: started.blocked };
        attempt = started.attempt;
      }
      if (attempt.endedAt === undefined) {
        attempt = this.finishTurn(run, turn, attempt, await this.awaitWorker(run, attempt));
        fresh = true;
      }
      const outcome = attempt.outcome ?? '';
      if (turn.accepted.includes(outcome)) return { kind: 'done', attempt, content: this.contentOf(run.runId, attemptId) };
      if (outcome === 'quota') {
        const provider = attempt.provider ?? 'codex';
        if (fresh) throw new ProviderHeld(provider, this.ctx.state.providerHold(provider)?.until ?? this.ctx.now() + 30 * minute);
        continue;
      }
      if (['retry', 'interrupted', 'invalid_output'].includes(outcome)) {
        failures++;
        continue;
      }
      return { kind: 'blocked', reason: turn.label + ' stopped with ' + outcome + '.' };
    }
  }

  private async startTurn(run: Run, thread: Attempt, turn: Turn, attemptId: string, failures: number):
    Promise<{ attempt: Attempt } | { blocked: string }> {
    const opening = turn.open(attemptId, failures);
    if ('blocked' in opening) return opening;
    const cap = this.ctx.cfg.workerSlots[turn.slot];
    let attempt: Attempt | undefined;
    for (;;) {
      attempt = this.ctx.state.tx(() => {
        const slot = this.ctx.state.freeSlot(turn.slot, cap);
        if (!slot) return undefined;
        const added: Attempt = { attemptId, runId: run.runId, stage: turn.stage, provider: opening.provider, startedAt: this.ctx.now(), slot, parentId: thread.attemptId };
        this.ctx.state.addAttempt(added);
        for (const { type, data } of opening.events) this.ctx.event(type, run, { stepId: turn.stage, attemptId, actor: turn.actor, data });
        return added;
      });
      if (attempt) break;
      await this.ctx.pause(workerPollMs);
    }
    if ('prompt' in opening.request) {
      const path = promptPath(this.ctx.cfg.statePath, attemptId);
      mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
      writeFileSync(path, redact(opening.request.prompt), { mode: 0o640 });
    }
    const response = await this.ctx.worker(opening.request);
    if (!response.ok) {
      this.ctx.log('worker_start_unconfirmed', { runId: run.runId, attemptId, reason: redact(response.error) });
      if (failures + 1 < maxFailures) await this.ctx.pause(refusedStartMs * (failures + 1));
    }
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

  private finishTurn(run: Run, turn: Turn, attempt: Attempt, result: FinishedResult | undefined): Attempt {
    const at = this.ctx.now();
    const { outcome, content, data }: TurnClosing = result ? turn.close(result) : { outcome: 'interrupted' };
    const provider: ProviderResult | undefined = result && 'message' in result ? result : undefined;
    return this.ctx.state.tx(() => {
      const current = this.ctx.state.getAttempt(attempt.attemptId)!;
      if (current.endedAt !== undefined) return current;
      const ended: Attempt = { ...attempt, endedAt: at, outcome, ...(provider?.sessionId ? { sessionId: provider.sessionId } : {}) };
      this.ctx.state.saveAttempt(ended);
      const artifacts = content === undefined ? [] : [this.ctx.state.addArtifact({
        runId: run.runId, stepId: turn.stage, attemptId: attempt.attemptId, role: turn.role, roleVersion: turn.roleVersion,
        schema: turn.schema, createdAt: at, content,
      })];
      if (outcome === 'quota' && attempt.provider) {
        const resetAt = provider?.resetAt;
        this.ctx.state.holdProvider(attempt.provider, resetAt && resetAt > at ? Math.min(resetAt, at + 30 * day) : at + 30 * minute, at);
      }
      this.ctx.event('step.finished', run, { stepId: turn.stage, attemptId: attempt.attemptId, actor: turn.actor, data: {
        outcome, provider: attempt.provider, durationMs: at - attempt.startedAt, artifacts,
        ...(provider?.usage ? { usage: provider.usage } : {}), ...data,
      } });
      if (content !== undefined) turn.recorded?.(ended, this.contentOf(run.runId, attempt.attemptId));
      return ended;
    });
  }

  private contentOf(runId: string, attemptId: string): unknown {
    const artifact = this.ctx.state.listArtifacts(runId).find((item) => item.attemptId === attemptId);
    if (!artifact) throw new Error('The output of ' + attemptId + ' is missing from the artifacts');
    return artifact.content;
  }

  /** One agent turn of a role: its route, prompt and output come from the role file and the project contract. */
  protected roleTurn(project: Project, run: Run, thread: Attempt, material: RoleMaterial, call: RoleCall): Promise<TurnResult> {
    const { name } = call;
    const extension = material.projectRoles[name];
    const role = resolveRole(this.ctx.roles, name, extension === undefined ? undefined : { text: extension, policySha: project.policySha });
    const output = role.header.output === 'dev@1' ? undefined : role.header.output satisfies ReadOutputId;
    const label = 'The ' + name + ' agent';
    const { app, models, packages } = material.contract;
    const sources = (app?.sources ?? []).map((source) => ({ name: source, description: this.ctx.cfg.sources.find((item) => item.name === source)?.description }));
    const accepted = output ? ['output'] : ['candidate', 'needs_input', 'blocked', ...(call.mayInstall ? ['install'] : [])];
    // Why the turn before this one was of no use; a restart forgets it, and the next turn just runs without.
    let refused: string | undefined;
    return this.turn(run, thread, {
      key: call.key, stage: name, slot: role.header.access, actor: 'role:' + name, label, role: name, roleVersion: role.version,
      schema: role.header.output, accepted,
      open: (attemptId, failures) => {
        const known = sources.flatMap(({ name, description }) => description === undefined ? [] : [{ name, description }]);
        if (known.length < sources.length) return { blocked: 'The repository contract names outside data this Neon does not have: ' + sources.filter(({ description }) => description === undefined).map(({ name }) => name).join(', ') + '.' };
        const route = selectRoute(role, { ...call.facts, retries: failures + (call.rounds ?? 0) }, this.ctx.cfg, models[name]);
        const until = this.ctx.state.providerHold(route.provider)?.until;
        if (until && until > this.ctx.now()) throw new ProviderHeld(route.provider, until);
        // A turn that failed may have broken its session: the retry starts a fresh one on the same checkout.
        const resumeId = !failures && call.resume?.provider === route.provider ? call.resume.sessionId : undefined;
        const prompt = buildPrompt(role, refused === undefined ? call.input : { ...call.input, previousAnswerRefused: refused }, { packages: packages !== undefined, sources: known, research: mayResearch(this.ctx.cfg, project) });
        if (prompt.length > maxPrompt) return { blocked: 'The ' + name + ' brief exceeds the prompt limit (' + prompt.length + ' characters).' };
        return {
          provider: route.provider,
          events: [
            { type: 'route.selected', data: {
              role: name, provider: route.provider, model: route.model ?? 'provider-default', effort: route.effort ?? 'provider-default', rule: route.rule,
            } },
            { type: 'step.started', data: {
              role: name, roleVersion: role.version, persona: role.header.persona, provider: route.provider, inputs: call.inputs,
            } },
          ],
          request: {
            op: 'start', runId: run.runId, attemptId, provider: route.provider, baseSha: run.baseSha!, prompt, timeoutMs: role.header.budget.timeoutMs,
            ...(role.header.search ? { search: this.ctx.cfg.research?.mode } : {}),
            ...(call.packages ? { packages: call.packages } : {}), ...(known.length ? { sources: known.map(({ name }) => name) } : {}),
            ...(output ? { output } : {}), ...(call.pictures ? { pictures: call.pictures } : {}), ...(resumeId ? { resumeId } : {}),
            ...(route.model ? { model: route.model } : {}), ...(route.effort ? { effort: route.effort } : {}),
          },
        };
      },
      close: (result) => {
        if (!('message' in result)) return { outcome: 'invalid_output' };
        const message = result.message ? { message: plainText(result.message, 500) } : {};
        if (!output) {
          refused = result.outcome === 'install' && !call.mayInstall ? 'No package can be installed in this project: do without.' : undefined;
          if (refused) return { outcome: 'invalid_output', data: { error: refused } };
          return accepted.includes(result.outcome)
            // The choices of a turn that only asks for packages come again with the change they are about.
            ? { outcome: result.outcome, content: { outcome: result.outcome, message: result.message, hypotheses: result.outcome === 'install' ? [] : result.hypotheses ?? [] }, data: message }
            : { outcome: result.outcome === 'output' ? 'invalid_output' : result.outcome, data: message };
        }
        if (result.outcome !== 'output') return { outcome: result.outcome, data: message };
        const parsed = parseOutput(output, result.output);
        const error = parsed.ok ? call.refuse?.(parsed.value, result.searched) : parsed.error;
        refused = error;
        // What left the house stays in the journal.
        const asked = result.searched ? { searches: result.searched.queries } : {};
        return parsed.ok && error === undefined ? { outcome: 'output', content: parsed.value, data: asked } : { outcome: 'invalid_output', data: { error, ...asked } };
      },
      ...(output ? {} : { recorded: (attempt: Attempt, content: unknown) =>
        this.ctx.hypotheses(run, attempt, (content as { hypotheses: Hypothesis[] }).hypotheses) }),
    });
  }
}
