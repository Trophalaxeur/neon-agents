// Prepare compute graph: triage → research? → planner → plan gates → proportionality? → typed outcome.
// Like the story graph it never waits for a human and never writes to GitHub: a question, a refusal or a plan
// is an outcome the lifecycle records. Role nodes call agents through the ports; the gates node is pure.
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { Project, RepoContractV2 } from '../config.js';
import type { GateDecision } from '../guards.js';
import { planGates } from '../lot.js';
import type { Findings } from '../research.js';
import type { PlannerOutput, ProportionalityOutput, StoryDraft, TriageOutput } from '../outputs.js';

export interface SnapshotIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

/** Everything the agents of one preparation see, fixed when the thread starts and kept in its checkpoint. */
export interface PrepareBrief {
  runId: string;
  lot: string;
  steering: { number: number; title: string; body: string };
  answers: { questionId: string; question: string; answer: string }[];
  stories: RepoContractV2['stories'];
  refs: RepoContractV2['refs'];
  /** Existing story issues, for a project whose backlog lives in issues. */
  issues: SnapshotIssue[];
  budgets: Project['budgets'];
  /** Why the preparation this one replaces was blocked. */
  stopped?: string;
  /** What earlier preparations of the request found on the web. */
  lookedUp?: Findings;
  /** Set when questions may be looked up on the web. */
  lookUp?: { questions: number };
}

export type RoleResult<T> = { kind: 'output'; value: T } | { kind: 'blocked'; reason: string };

export interface PreparePorts {
  /** One agent turn; `call` is unique within the thread (`planner:2` is the second planning round). */
  triage(call: string, input: Record<string, unknown>): Promise<RoleResult<TriageOutput>>;
  /** Everything found on the web for the request, this search included. One that fails finds nothing, and says so. */
  research(call: string, questions: string[]): Promise<Findings>;
  planner(call: string, input: Record<string, unknown>): Promise<RoleResult<PlannerOutput>>;
  proportionality(call: string, input: Record<string, unknown>): Promise<RoleResult<ProportionalityOutput>>;
  pathExists(path: string): boolean;
}

export type PrepareOutcome =
  | { kind: 'plan'; triage: TriageOutput; plan: PlannerOutput; gates: GateDecision[]; review?: ProportionalityOutput; rounds: number }
  | { kind: 'single'; triage: TriageOutput }
  | { kind: 'needs_input'; question: string; stage: string }
  | { kind: 'refused'; gates: GateDecision[]; rounds: number }
  | { kind: 'blocked'; reason: string; stage: string };

/** At most one plan revision after a `simplify` verdict; a second one goes to the maintainer. */
const maxRounds = 2;

function last<T>(_previous: T, next: T): T {
  return next;
}

const PrepareState = Annotation.Root({
  brief: Annotation<PrepareBrief>(),
  // Channel names differ from node names, as LangGraph requires.
  triaged: Annotation<TriageOutput | undefined>({ reducer: last, default: () => undefined }),
  found: Annotation<Findings | undefined>({ reducer: last, default: () => undefined }),
  draft: Annotation<PlannerOutput | undefined>({ reducer: last, default: () => undefined }),
  verdict: Annotation<ProportionalityOutput | undefined>({ reducer: last, default: () => undefined }),
  decisions: Annotation<GateDecision[]>({ reducer: last, default: () => [] }),
  round: Annotation<number>({ reducer: last, default: () => 0 }),
  outcome: Annotation<PrepareOutcome | undefined>({ reducer: last, default: () => undefined }),
});

type Prepare = typeof PrepareState.State;

/** Rules for the proportionality review: something new enters the project, or a story is large. */
export function needsReview(stories: StoryDraft[]): boolean {
  return stories.some((story) => story.introduces.length > 0 || story.size === 'L');
}

function request(brief: PrepareBrief, lookedUp = brief.lookedUp) {
  return { lot: brief.lot, steering: brief.steering, answers: brief.answers, ...(lookedUp ? { lookedUp } : {}), ...(brief.stopped ? { previousAttemptStopped: brief.stopped } : {}) };
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error('Prepare graph reached a node without its ' + what);
  return value;
}

export function buildPrepareGraph(ports: PreparePorts, checkpointer: BaseCheckpointSaver) {
  return new StateGraph(PrepareState)
    .addNode('triage', async (state: Prepare): Promise<Partial<Prepare>> => {
      const { brief } = state;
      const result = await ports.triage('triage', { ...request(brief), stories: brief.stories, refs: brief.refs, issues: brief.issues, ...(brief.lookUp ? { lookUp: brief.lookUp } : {}) });
      if (result.kind === 'blocked') return { outcome: { kind: 'blocked', reason: result.reason, stage: 'triage' } };
      const triage = result.value;
      if (triage.route === 'needs_input') return { triaged: triage, outcome: { kind: 'needs_input', question: triage.question, stage: 'triage' } };
      if (triage.route !== 'prepare-backlog' && !triage.research.length) return { triaged: triage, outcome: { kind: 'single', triage } };
      return { triaged: triage };
    })
    .addNode('research', async (state: Prepare): Promise<Partial<Prepare>> => {
      const triage = required(state.triaged, 'triage');
      const found = await ports.research('research', triage.research);
      return triage.route === 'prepare-backlog' ? { found } : { found, outcome: { kind: 'single', triage } };
    })
    .addNode('planner', async (state: Prepare): Promise<Partial<Prepare>> => {
      const { brief } = state;
      const round = state.round + 1;
      const feedback = state.verdict ? { criterion: state.verdict.criterion, alternative: state.verdict.alternative, reason: state.verdict.reason } : undefined;
      const result = await ports.planner('planner:' + round, {
        ...request(brief, state.found), triage: state.triaged, stories: brief.stories, refs: brief.refs, issues: brief.issues,
        limits: { issuesPerLot: brief.budgets.issuesPerLot, targetsPerLot: brief.budgets.targetsPerLot }, ...(feedback ? { feedback } : {}),
      });
      if (result.kind === 'blocked') return { round, outcome: { kind: 'blocked', reason: result.reason, stage: 'planner' } };
      const plan = result.value;
      if (plan.outcome === 'needs_input') return { round, draft: plan, outcome: { kind: 'needs_input', question: plan.message, stage: 'planner' } };
      if (plan.outcome === 'blocked') return { round, draft: plan, outcome: { kind: 'blocked', reason: plan.message || 'The planner could not plan.', stage: 'planner' } };
      return { round, draft: plan, verdict: undefined };
    })
    .addNode('gates', (state: Prepare): Partial<Prepare> => {
      const plan = required(state.draft, 'plan');
      const gates = planGates({
        stories: plan.stories, budgets: state.brief.budgets, snapshot: state.brief.issues.map((issue) => issue.number),
        steering: state.brief.steering.number, pathExists: (path) => ports.pathExists(path),
      });
      if (gates.some((gate) => gate.verdict === 'refused')) return { decisions: gates, outcome: { kind: 'refused', gates, rounds: state.round } };
      return { decisions: gates };
    })
    .addNode('proportionality', async (state: Prepare): Promise<Partial<Prepare>> => {
      const plan = required(state.draft, 'plan');
      const result = await ports.proportionality('proportionality:' + state.round, {
        ...request(state.brief, state.found), plan: { stories: plan.stories, justification: plan.justification },
      });
      if (result.kind === 'blocked') return { outcome: { kind: 'blocked', reason: result.reason, stage: 'proportionality' } };
      const review = result.value;
      const triage = required(state.triaged, 'triage');
      if (review.verdict === 'pass') {
        return { verdict: review, outcome: { kind: 'plan', triage, plan, gates: state.decisions, review, rounds: state.round } };
      }
      if (review.verdict === 'simplify' && state.round < maxRounds) return { verdict: review };
      return { verdict: review, outcome: { kind: 'needs_input', stage: 'proportionality',
        question: 'JeanMichel finds the plan larger than the request needs (' + review.criterion + '). Smaller option: '
          + (review.alternative || 'none given') + '. Should Neon propose the smaller option?' } };
    })
    .addNode('accept', (state: Prepare): Partial<Prepare> => ({ outcome: {
      kind: 'plan', triage: required(state.triaged, 'triage'), plan: required(state.draft, 'plan'), gates: state.decisions, rounds: state.round,
    } }))
    .addEdge(START, 'triage')
    .addConditionalEdges('triage', (state: Prepare) => state.outcome ? END : state.triaged?.research.length ? 'research' : 'planner', ['research', 'planner', END])
    .addConditionalEdges('research', (state: Prepare) => state.outcome ? END : 'planner', ['planner', END])
    .addConditionalEdges('planner', (state: Prepare) => state.outcome ? END : 'gates', ['gates', END])
    .addConditionalEdges('gates', (state: Prepare) => {
      if (state.outcome) return END;
      return needsReview(required(state.draft, 'plan').stories) ? 'proportionality' : 'accept';
    }, ['proportionality', 'accept', END])
    .addConditionalEdges('proportionality', (state: Prepare) => state.outcome ? END : 'planner', ['planner', END])
    .addEdge('accept', END)
    .compile({ checkpointer });
}

export type PrepareGraph = ReturnType<typeof buildPrepareGraph>;

function threadConfig(threadId: string) {
  return { configurable: { thread_id: threadId } };
}

export async function prepareThreadStarted(graph: PrepareGraph, threadId: string): Promise<boolean> {
  return Boolean((await graph.getState(threadConfig(threadId))).values.brief);
}

/** Starts a thread with its brief, or resumes it from its last checkpoint; a finished thread returns its outcome. */
export async function runPrepare(graph: PrepareGraph, threadId: string, brief?: PrepareBrief): Promise<PrepareOutcome> {
  const config = { ...threadConfig(threadId), durability: 'sync' as const };
  const snapshot = await graph.getState(threadConfig(threadId));
  const started = Boolean(snapshot.values.brief);
  if (!started && !brief) throw new Error('No checkpoint to resume for ' + threadId);
  if (started && brief) throw new Error('Thread ' + threadId + ' already started');
  const values = started && !snapshot.next.length ? snapshot.values : await graph.invoke(brief ? { brief } : null, config);
  if (!values.outcome) throw new Error('Prepare graph ended without an outcome');
  return values.outcome;
}
