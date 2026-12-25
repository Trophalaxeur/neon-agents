// Read-only projection of a run from the Neon state: the journal, attempts, questions, artifacts and
// outbox. It never calls GitHub or a provider, so it can be regenerated at any time, during a run too.
import { redact } from '../redact.js';
import type { NeonEvent, Run, State } from '../state.js';

export const traceSchemaVersion = 1;

// Fallback for events written before step.started carried the persona (roles/personas.yml is the source).
export const personas: Record<string, string> = {
  dev: 'Gérard', verifier: 'Banc d’essai', controller: 'Marcel', installer: 'Marcel', maintainer: 'Patron',
  triage: 'Monique', planner: 'Martine', proportionality: 'JeanMichel', qa: 'Bernard', user: 'Ginette', visit: 'Ginette', look: 'Ginette',
  intake: 'Monique', spec: 'Josiane', report: 'Martine', research: 'Colette',
  'prepare-graph': 'Marcel', 'story-graph': 'Marcel', 'user-graph': 'Marcel', 'desk-graph': 'Marcel', 'report-graph': 'Marcel',
};
const plannedSteps: Record<string, string[]> = {
  'poc-docs': ['dev', 'verify', 'publish'], prepare: ['prepare', 'triage', 'planner'], story: ['dev', 'publish', 'merge'],
  desk: ['desk', 'intake'], report: ['report'],
};

export interface Segment {
  kind: 'attempt' | 'wait' | 'queue' | 'publish';
  start: number;
  end?: number;
  durationMs: number;
  /** True when the segment is still open: its duration is measured up to the projection time. */
  ongoing: boolean;
  stepId?: string;
  attemptId?: string;
  role?: string;
  provider?: string;
  outcome?: string;
  reason?: string;
}

export interface StepCard {
  attemptId: string;
  stepId: string;
  role: string;
  persona: string;
  roleVersion?: string;
  provider?: string;
  model?: string;
  effort?: string;
  routeRule?: string;
  /** `from`: the role whose result it is. */
  inputs: { type: string; ref: string; from?: string }[];
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  partial: boolean;
  outcome?: string;
  usage: string;
  artifacts: { artifactId: string; schema: string; contentHash: string; summary: string }[];
  decisions: { decision: string; reason?: string; at: number }[];
}

export interface EffectView {
  actionKey: string;
  type: string;
  target?: string;
  status: string;
  remoteId?: number;
  history: { state: string; at: number; detail?: string }[];
}

export interface RunTrace {
  schemaVersion: number;
  generatedAt: string;
  run: {
    runId: string; repoId: number; issueNumber: number; profile: string; promptVersion?: string;
    status: string; stage: string; title: string; createdAt: number; updatedAt: number;
  };
  path: { planned: string[]; engaged: { stepId: string; attempts: number; outcomes: string[] }[];
    skipped: { stepId: string; reason: string }[]; current: { stage: string; status: string; blocker?: string } };
  timeline: Segment[];
  steps: StepCard[];
  gates: NeonEvent[];
  effects: EffectView[];
  /** Questions (`Q<n>`) and decisions (`D<n>`) of the run. */
  questions: { questionId: string; text: string; publishedAt?: number; answeredAt?: number; answer?: string }[];
  hypotheses: { id: string; choice: string; reason: string; alternatives: string[]; at: number; attemptId?: string }[];
  lineage: { issue: number; pr?: number; branch: string; baseRef: string; baseSha?: string; contract?: string;
    candidateSha?: string; verifiedSha?: string; mergeSha?: string; attempts: { attemptId: string; stepId: string; provider?: string; outcome?: string }[] };
  metrics: { activeMs: number; queueMs: number; publishMs: number; waitMs: Record<string, number>;
    attempts: number; retries: number; corrections: number; fallbacks: number; refusals: number; usage: string };
  events: NeonEvent[];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function summary(content: unknown): string {
  if (content !== null && typeof content === 'object') {
    const record = content as Record<string, unknown>;
    if (typeof record.message === 'string') return String(record.outcome ?? '') + ': ' + record.message.slice(0, 500);
    if (typeof record.passed === 'boolean') return (record.passed ? 'passed' : 'failed') + ' on ' + String(record.sha);
  }
  return JSON.stringify(content).slice(0, 500);
}

function usageText(value: unknown): string {
  if (value === null || typeof value !== 'object') return 'unknown';
  const usage = value as Record<string, unknown>;
  const parts = [usage.model ? 'model ' + String(usage.model) : '', usage.effort ? 'effort ' + String(usage.effort) : ''];
  if (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number') {
    parts.push('in ' + String(usage.inputTokens ?? 'unknown') + (typeof usage.cachedInputTokens === 'number' ? ' (cached ' + usage.cachedInputTokens + ')' : '')
      + ' / out ' + String(usage.outputTokens ?? 'unknown') + ' tokens' + (usage.scope === 'thread' ? ', thread total' : ''));
  } else {
    parts.push('tokens unknown');
  }
  return parts.filter(Boolean).join(' · ');
}

type OpenSegment = Omit<Segment, 'durationMs' | 'ongoing'>;

/**
 * What the run did, in order. Attempts may overlap: the checks and reviews of a candidate run side by side. The
 * graph thread around them is left out, since its steps already say what it was doing.
 */
function timeline(events: NeonEvent[], until: number): Segment[] {
  const segments: Segment[] = [];
  const running = new Map<string, OpenSegment>();
  let open: OpenSegment | undefined;
  const close = (at: number) => {
    if (open && at > open.start) segments.push({ ...open, end: at, durationMs: at - open.start, ongoing: false });
    open = undefined;
  };
  const finish = (attemptId: string, at: number, outcome?: string) => {
    const segment = running.get(attemptId);
    running.delete(attemptId);
    if (segment && at > segment.start) segments.push({ ...segment, outcome, end: at, durationMs: at - segment.start, ongoing: false });
  };
  for (const event of events) {
    const data = event.data;
    switch (event.type) {
      case 'run.admitted':
      case 'run.resumed':
        close(event.at);
        open = { kind: 'queue', start: event.at, reason: text(data.cause) };
        break;
      case 'step.started':
        if (!event.attemptId || data.graph !== undefined) break;
        close(event.at);
        running.set(event.attemptId, { kind: 'attempt', start: event.at, stepId: event.stepId, attemptId: event.attemptId,
          role: text(data.role), provider: text(data.provider) });
        break;
      case 'step.finished':
        if (event.attemptId) finish(event.attemptId, event.at, text(data.outcome));
        if (!running.size && !open) open = { kind: 'queue', start: event.at };
        break;
      case 'decision.recorded':
        if (data.decision === 'publish') {
          close(event.at);
          open = { kind: 'publish', start: event.at };
        }
        break;
      case 'run.waiting':
        close(event.at);
        open = { kind: 'wait', start: event.at, reason: text(data.reason) };
        break;
      case 'run.blocked':
      case 'run.finished':
        close(event.at);
        for (const attemptId of [...running.keys()]) finish(attemptId, event.at);
        break;
      default:
    }
  }
  for (const segment of [...running.values(), ...(open ? [open] : [])]) {
    segments.push({ ...segment, durationMs: Math.max(0, until - segment.start), ongoing: true });
  }
  return segments.sort((left, right) => left.start - right.start);
}

/** Wall-clock time covered by the segments: overlapping attempts count once. */
function covered(segments: Segment[]): number {
  let total = 0;
  let reached = -Infinity;
  for (const { start, durationMs } of segments) {
    const end = start + durationMs;
    if (end > reached) total += end - Math.max(start, reached);
    reached = Math.max(reached, end);
  }
  return total;
}

function effects(state: State, run: Run, events: NeonEvent[]): EffectView[] {
  const views = new Map<string, EffectView>();
  for (const event of events) {
    const key = text(event.data.actionKey);
    if (!key) continue;
    let view = views.get(key);
    const stateName = { 'effect.intent': 'proposed', 'gate.decided': text(event.data.verdict), 'effect.confirmed': 'applied',
      'effect.uncertain': 'uncertain', 'effect.blocked': 'refused' }[event.type as string];
    if (!stateName) continue;
    if (!view) {
      view = { actionKey: key, type: text(event.data.type) ?? 'unknown', target: text(event.data.target), status: stateName, history: [] };
      views.set(key, view);
    }
    if (event.type === 'effect.confirmed' && typeof event.data.remoteId === 'number') view.remoteId = event.data.remoteId;
    view.history.push({ state: stateName, at: event.at, detail: text(event.data.reason) });
    view.status = stateName;
  }
  // The publication gate is journaled per verified SHA, not per action key: attach it to the push it decided on.
  const pushes = [...views.values()].filter((view) => view.type === 'push');
  for (const event of events) {
    if (event.type !== 'gate.decided' || event.data.gate !== 'publication' || event.data.rule === 'write-paths') continue;
    const push = pushes.findLast((view) => view.history[0]!.at <= event.at);
    if (!push) continue;
    push.history.push({ state: String(event.data.verdict), at: event.at, detail: text(event.data.reason) });
    push.history.sort((a, b) => a.at - b.at);
  }
  for (const view of views.values()) {
    const stored = state.getEffect(run.runId, view.actionKey);
    if (stored && stored.status !== 'done' && view.status === 'proposed') view.status = stored.status;
  }
  return [...views.values()];
}

export function traceRun(state: State, runId: string, now: number = Date.now()): RunTrace {
  const run = state.getRun(runId);
  if (!run) throw new Error('Unknown run ' + runId);
  const events = state.listEvents({ runId });
  // Refusals before a run exists (unknown actor, edited or malformed command) belong to the same issue.
  const issueGates = state.listEvents({ repoId: run.repoId, issueNumber: run.issueNumber, runless: true })
    .filter((event) => event.type === 'gate.decided');
  const attempts = state.listAttempts(runId);
  const artifacts = state.listArtifacts(runId);

  const steps: StepCard[] = attempts.map((attempt) => {
    const of = (type: string) => events.find((event) => event.type === type && event.attemptId === attempt.attemptId);
    const started = of('step.started');
    const route = of('route.selected');
    const role = text(started?.data.role) ?? (attempt.provider ? 'dev' : 'verifier');
    const finished = of('step.finished');
    const finishedAt = finished?.at;
    const reported = finished?.data.usage as Record<string, unknown> | undefined;
    const nextStart = events.find((event) => event.type === 'step.started' && event.at > attempt.startedAt && event.attemptId !== attempt.attemptId)?.at;
    return {
      attemptId: attempt.attemptId, stepId: attempt.stage, role, persona: text(started?.data.persona) ?? personas[role] ?? role,
      roleVersion: text(started?.data.roleVersion), provider: attempt.provider,
      model: text(reported?.model) ?? text(route?.data.model), effort: text(reported?.effort) ?? text(route?.data.effort),
      routeRule: text(route?.data.rule),
      inputs: Array.isArray(started?.data.inputs) ? started.data.inputs as StepCard['inputs'] : [],
      startedAt: attempt.startedAt, endedAt: attempt.endedAt,
      durationMs: attempt.endedAt === undefined ? undefined : attempt.endedAt - attempt.startedAt,
      partial: attempt.endedAt !== undefined && attempt.outcome === 'interrupted',
      outcome: attempt.outcome, usage: attempt.provider ? usageText(reported) : 'not applicable',
      artifacts: artifacts.filter((artifact) => artifact.attemptId === attempt.attemptId).map((artifact) => ({
        artifactId: artifact.artifactId, schema: artifact.schema, contentHash: artifact.contentHash, summary: summary(artifact.content),
      })),
      decisions: events.filter((event) => event.type === 'decision.recorded' && event.at >= (finishedAt ?? Infinity)
        && (nextStart === undefined || event.at <= nextStart))
        .map((event) => ({ decision: String(event.data.decision), reason: text(event.data.reason), at: event.at })),
    };
  });

  const segments = timeline(events, now);
  const sum = (kind: Segment['kind']) => segments.filter((segment) => segment.kind === kind).reduce((total, segment) => total + segment.durationMs, 0);
  const waitMs: Record<string, number> = {};
  for (const segment of segments) {
    if (segment.kind === 'wait') waitMs[segment.reason ?? 'unknown'] = (waitMs[segment.reason ?? 'unknown'] ?? 0) + segment.durationMs;
  }
  const count = (predicate: (event: NeonEvent) => boolean) => events.filter(predicate).length;
  const gates = [...issueGates, ...events.filter((event) => event.type === 'gate.decided')].sort((a, b) => a.at - b.at || a.id - b.id);
  const planned = plannedSteps[run.profile] ?? [];
  const engaged = [...new Set(attempts.map((attempt) => attempt.stage))].map((stepId) => ({
    stepId, attempts: attempts.filter((attempt) => attempt.stage === stepId).length,
    outcomes: attempts.filter((attempt) => attempt.stage === stepId).map((attempt) => attempt.outcome ?? 'running'),
  }));
  const reached = new Set([...engaged.map((step) => step.stepId), ...(run.verifiedSha ? ['publish'] : []), ...(run.mergeSha ? ['merge'] : [])]);
  const waiting = [...events].reverse().find((event) => event.type === 'run.waiting');

  return {
    schemaVersion: traceSchemaVersion,
    generatedAt: new Date(now).toISOString(),
    run: {
      runId: run.runId, repoId: run.repoId, issueNumber: run.issueNumber, profile: run.profile, promptVersion: run.promptVersion,
      status: run.status, stage: run.stage, title: redact(run.brief.title), createdAt: run.createdAt, updatedAt: run.updatedAt,
    },
    path: {
      planned, engaged,
      skipped: ['blocked', 'closed'].includes(run.status)
        ? planned.filter((stepId) => !reached.has(stepId)).map((stepId) => ({ stepId, reason: 'run ' + run.status + ' before this step' }))
        : [],
      current: {
        stage: run.stage, status: run.status,
        blocker: run.status === 'blocked' ? run.feedback && redact(run.feedback)
          : ['waiting_input', 'waiting_quota', 'pr_open', 'waiting_approval'].includes(run.status) ? 'waiting: ' + String(waiting?.data.reason) : undefined,
      },
    },
    timeline: segments,
    steps,
    gates,
    effects: effects(state, run, events),
    questions: [
      ...state.listQuestions(runId).map((question) => ({
        questionId: question.questionId, text: redact(question.text), publishedAt: question.publishedAt,
        answeredAt: question.answeredAt, answer: question.answer === undefined ? undefined : redact(question.answer),
      })),
      ...state.listDecisions(runId).map((decision) => ({
        questionId: decision.decisionId, text: redact(decision.text), publishedAt: decision.createdAt,
        answeredAt: decision.answeredAt, answer: decision.option,
      })),
    ],
    hypotheses: events.filter((event) => event.type === 'hypothesis.recorded').map((event) => ({
      id: String(event.data.id), choice: String(event.data.choice), reason: String(event.data.reason),
      alternatives: Array.isArray(event.data.alternatives) ? event.data.alternatives.map(String) : [], at: event.at, attemptId: event.attemptId,
    })),
    lineage: {
      issue: run.issueNumber, pr: run.prNumber, branch: run.branch, baseRef: run.baseRef, baseSha: run.baseSha,
      contract: run.specificationsRef, candidateSha: run.candidateSha, verifiedSha: run.verifiedSha, mergeSha: run.mergeSha,
      attempts: attempts.map((attempt) => ({ attemptId: attempt.attemptId, stepId: attempt.stage, provider: attempt.provider, outcome: attempt.outcome })),
    },
    metrics: {
      activeMs: covered(segments.filter((segment) => segment.kind === 'attempt')), queueMs: sum('queue'), publishMs: sum('publish'), waitMs, attempts: attempts.length,
      retries: count((event) => event.type === 'run.waiting' && event.data.reason === 'retry'),
      // A story corrects inside its graph, which reports its dev turns when it ends.
      corrections: count((event) => event.type === 'decision.recorded' && event.data.decision === 'correct')
        + events.reduce((total, event) => total + (event.type === 'step.finished' && typeof event.data.cycles === 'number' ? Math.max(0, event.data.cycles - 1) : 0), 0),
      fallbacks: count((event) => event.type === 'decision.recorded' && event.data.decision === 'fallback'),
      refusals: gates.filter((event) => event.data.verdict === 'refused').length,
      usage: steps.some((step) => step.usage.includes('tokens') && !step.usage.includes('tokens unknown')) ? 'per step card' : 'unknown',
    },
    events,
  };
}

export interface RunSummary {
  runId: string;
  issueNumber: number;
  status: string;
  stage: string;
  createdAt: number;
  updatedAt: number;
  pr?: number;
  events: number;
  refusals: number;
}

export function listTraces(state: State, repoId?: number, issueNumber?: number): { runs: RunSummary[]; refusals: NeonEvent[] } {
  const runs = (issueNumber !== undefined && repoId !== undefined ? state.listRunsForIssue(repoId, issueNumber) : state.listRuns())
    .filter((run) => (repoId === undefined || run.repoId === repoId) && (issueNumber === undefined || run.issueNumber === issueNumber));
  return {
    runs: runs.map((run) => {
      const events = state.listEvents({ runId: run.runId });
      return {
        runId: run.runId, issueNumber: run.issueNumber, status: run.status, stage: run.stage, createdAt: run.createdAt,
        updatedAt: run.updatedAt, pr: run.prNumber, events: events.length,
        refusals: events.filter((event) => event.type === 'gate.decided' && event.data.verdict === 'refused').length,
      };
    }),
    refusals: state.listEvents({ repoId, issueNumber, runless: true })
      .filter((event) => event.type === 'gate.decided' && event.data.verdict === 'refused'),
  };
}
