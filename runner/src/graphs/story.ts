// Story compute graph: baseline? → dev → [checks ∥ qa? ∥ look? ∥ proportionality?] → synthesis → back to dev (at most
// fixCycles) → typed outcome. A thread may also start from an existing candidate, to check it again on a new base.
// The graph never waits for a human and never writes to GitHub: the lifecycle records its outcome.
import { Annotation, END, Send, START, StateGraph, type RetryPolicy } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { Visit } from '../look.js';
import type { ProportionalityOutput } from '../outputs.js';

export interface CheckSpec {
  name: string;
  run: string;
  blocking: boolean;
  /** Added to `run` for the report of its tests. */
  report?: string;
}

export interface StoryBrief {
  runId: string;
  baseSha: string;
  criteria: string[];
  checks: CheckSpec[];
  qa: boolean;
  /** Use the application of each candidate in a browser. */
  look?: boolean;
  fixCycles: number;
  /** Run the checks on the base first: nothing proves it is green. */
  baseline?: boolean;
  /** Check this existing commit instead of starting with a dev turn. */
  candidate?: string;
  /** What the maintainer or an earlier run already said about the work. */
  feedback?: string[];
}

export type DevResult =
  /** `review`: the change needs a proportionality review. */
  | { kind: 'candidate'; sha: string; review?: boolean }
  /** The change left its boundary: nothing was built from it, the dev role may correct it. */
  | { kind: 'refused'; reason: string }
  | { kind: 'needs_input'; question: string }
  | { kind: 'blocked'; reason: string };

export interface CheckResult {
  name: string;
  sha: string;
  passed: boolean;
  blocking: boolean;
  log: string;
  /** What its report says of its tests. */
  note?: string;
}

/** Why a story stops on its checks. */
export function redChecks(names: string[], corrections: number): string {
  return 'Blocking checks still fail after ' + corrections + ' corrections: ' + names.join(', ');
}

export interface QaVerdict {
  sha: string;
  /** `not_run`: the review gave no usable answer, `notes` says why. */
  verdict: 'pass' | 'concerns' | 'not_run';
  notes: string;
  /** What only the maintainer can check. */
  manual?: string[];
}

/** The same for an agent that used the application. */
export interface LookVerdict extends Omit<QaVerdict, 'manual'> {
  /** Visits whose every step worked: they must work again once the application is online. */
  visits?: Visit[];
}

export interface Review extends ProportionalityOutput {
  sha: string;
}

export type StoryOutcome =
  /** `qaRework` and `lookRework`: the concerns that sent an earlier candidate back to dev. */
  | { kind: 'candidate'; sha: string; cycles: number; checks: CheckResult[]; qa: QaVerdict[]; qaRework?: string; look?: LookVerdict; lookRework?: string; review?: Review }
  | { kind: 'needs_input'; question: string; cycles: number }
  /** `baseRed`: the checks already failed on the base, and no candidate repaired them. `failed`: the checks that stopped it. */
  | { kind: 'blocked'; reason: string; cycles: number; baseRed?: boolean; failed?: { name: string; log: string }[] };

export interface DevInput {
  brief: StoryBrief;
  cycle: number;
  previousSha?: string;
  feedback: string[];
}

/** Side effects of the graph nodes: worker calls in production, scripted in simulation. */
export interface StoryPorts {
  dev(input: DevInput): Promise<DevResult>;
  /** `cycle` 0 is the baseline. */
  check(check: CheckSpec, sha: string, cycle: number): Promise<Pick<CheckResult, 'passed' | 'log' | 'note'>>;
  qa(sha: string, criteria: string[], cycle: number): Promise<Omit<QaVerdict, 'sha'>>;
  look?(sha: string, cycle: number): Promise<Omit<LookVerdict, 'sha'>>;
  proportionality?(sha: string, cycle: number): Promise<ProportionalityOutput>;
}

export interface StoryGraphOptions {
  /** Retries for infrastructure errors thrown by a check or QA node (a red check is a result, not an error). */
  retry?: RetryPolicy;
  /** Wall-clock cap for one check or QA attempt, in milliseconds. */
  timeoutMs?: number;
}

interface CheckTask {
  check: CheckSpec;
  sha: string;
  cycle: number;
}

interface QaTask {
  sha: string;
  criteria: string[];
  cycle: number;
}

/** The proportionality review, or the look at the application. */
interface ReviewTask {
  sha: string;
  cycle: number;
}

const logLimit = 4000;

function last<T>(_previous: T, next: T): T {
  return next;
}

const StoryState = Annotation.Root({
  brief: Annotation<StoryBrief>(),
  cycle: Annotation<number>({ reducer: last, default: () => 0 }),
  candidateSha: Annotation<string | undefined>({ reducer: last, default: () => undefined }),
  needsReview: Annotation<boolean>({ reducer: last, default: () => false }),
  feedback: Annotation<string[]>({ reducer: last, default: () => [] }),
  checkResults: Annotation<CheckResult[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  qaVerdicts: Annotation<QaVerdict[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  lookVerdicts: Annotation<LookVerdict[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  reviews: Annotation<Review[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  redBase: Annotation<boolean>({ reducer: last, default: () => false }),
  outcome: Annotation<StoryOutcome | undefined>({ reducer: last, default: () => undefined }),
});

type Story = typeof StoryState.State;

/** The verdict on this candidate, and the concerns that sent an earlier one back: that happens once, the rest is left to the maintainer. */
function judged<T extends LookVerdict>(verdicts: T[], sha: string): { verdict?: T; rework?: string; correct: boolean } {
  const verdict = verdicts.findLast((item) => item.sha === sha);
  const rework = verdicts.find((item) => item !== verdict && item.verdict === 'concerns')?.notes;
  return { verdict, rework, correct: verdict?.verdict === 'concerns' && rework === undefined };
}

function synthesize(state: Story): Partial<Story> {
  const { brief, cycle, candidateSha } = state;
  if (!candidateSha) throw new Error('Synthesis reached without a candidate');
  const results = brief.checks.map((check) => {
    const result = state.checkResults.find((item) => item.name === check.name && item.sha === candidateSha);
    if (!result) throw new Error('Missing result for check ' + check.name + ' on ' + candidateSha);
    return result;
  });
  const quality = judged(state.qaVerdicts, candidateSha);
  const look = judged(state.lookVerdicts, candidateSha);
  const failed = results.filter((item) => item.blocking && !item.passed);
  const review = state.reviews.find((item) => item.sha === candidateSha);
  // Each review sends the change back once; what it still says after that is left to the maintainer.
  const simplify = review?.verdict === 'simplify' && !state.reviews.some((item) => item !== review && item.verdict === 'simplify');
  if (!failed.length && ((!simplify && !quality.correct && !look.correct) || cycle > brief.fixCycles)) {
    return { outcome: {
      kind: 'candidate', sha: candidateSha, cycles: cycle, checks: results, qa: quality.verdict ? [quality.verdict] : [],
      ...(quality.rework === undefined ? {} : { qaRework: quality.rework }),
      ...(look.verdict ? { look: look.verdict } : {}), ...(look.rework === undefined ? {} : { lookRework: look.rework }), ...(review ? { review } : {}),
    } };
  }
  if (cycle > brief.fixCycles) {
    return { outcome: {
      kind: 'blocked', cycles: cycle, ...(state.redBase ? { baseRed: true } : {}),
      reason: redChecks(failed.map((item) => item.name), brief.fixCycles),
      failed: failed.map(({ name, log }) => ({ name, log })),
    } };
  }
  const notes = [
    ...(quality.verdict?.verdict === 'concerns' ? ['qa: ' + quality.verdict.notes] : []),
    ...(look.verdict?.verdict === 'concerns' ? ['look: ' + look.verdict.notes] : []),
  ];
  const smaller = review && review.verdict === 'simplify' ? ['proportionality: ' + review.reason + ' Smaller option: ' + review.alternative] : [];
  // A candidate with every check green repaired the base, whatever stops the story after it.
  return { feedback: failed.map((item) => item.name + ': ' + item.log).concat(smaller, notes), ...(failed.length ? {} : { redBase: false }) };
}

export function buildStoryGraph(ports: StoryPorts, checkpointer: BaseCheckpointSaver, options: StoryGraphOptions = {}) {
  const policy = { retryPolicy: options.retry ?? { maxAttempts: 2 }, ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }) };
  const examined = async (check: CheckSpec, sha: string, cycle: number): Promise<CheckResult> => {
    const { passed, log, note } = await ports.check(check, sha, cycle);
    return { name: check.name, sha, passed, blocking: check.blocking, log: log.slice(-logLimit), ...(note ? { note } : {}) };
  };
  /** What runs in parallel on a candidate. */
  const examine = (state: Story): Send[] | 'synthesis' => {
    const sha = state.candidateSha;
    if (!sha) throw new Error('Nothing to examine: no candidate');
    const { brief, cycle } = state;
    const sends: Send[] = brief.checks.map((check) => new Send('check', { check, sha, cycle }));
    if (brief.qa) sends.push(new Send('qa', { sha, criteria: brief.criteria, cycle }));
    if (brief.look && ports.look) sends.push(new Send('look', { sha, cycle }));
    if (state.needsReview && ports.proportionality) sends.push(new Send('proportionality', { sha, cycle }));
    return sends.length ? sends : 'synthesis';
  };
  return new StateGraph(StoryState)
    .addNode('enter', (state: Story): Partial<Story> => ({
      feedback: state.brief.feedback ?? [], ...(state.brief.candidate ? { candidateSha: state.brief.candidate, cycle: 1 } : {}),
    }))
    .addNode('baseline', async (state: Story): Promise<Partial<Story>> => {
      const { brief } = state;
      const checkResults = await Promise.all(brief.checks.map((check) => examined(check, brief.baseSha, 0)));
      const red = checkResults.filter((item) => item.blocking && !item.passed);
      return { redBase: red.length > 0, checkResults, feedback: state.feedback.concat(red.map(({ name, log }) => 'Already failing before this story, repair it first. ' + name + ': ' + log)) };
    })
    .addNode('dev', async (state: Story): Promise<Partial<Story>> => {
      const cycle = state.cycle + 1;
      const result = await ports.dev({ brief: state.brief, cycle, previousSha: state.candidateSha, feedback: state.feedback });
      if (result.kind === 'candidate') return { cycle, candidateSha: result.sha, needsReview: result.review === true, feedback: [] };
      if (result.kind === 'needs_input') return { cycle, outcome: { kind: 'needs_input', question: result.question, cycles: cycle } };
      if (result.kind === 'refused' && cycle <= state.brief.fixCycles) return { cycle, candidateSha: undefined, feedback: ['boundary: ' + result.reason] };
      // Dev gave up: what the checks said about the last commit they saw, be it the base, is what the maintainer needs to judge that.
      const seen = state.checkResults.at(-1)?.sha;
      const failed = state.brief.checks.flatMap(({ name }) => state.checkResults.findLast((item) => item.sha === seen && item.name === name) ?? [])
        .filter((item) => item.blocking && !item.passed);
      return { cycle, outcome: {
        kind: 'blocked', reason: result.reason, cycles: cycle, ...(state.redBase ? { baseRed: true } : {}),
        ...(failed.length ? { failed: failed.map(({ name, log }) => ({ name, log })) } : {}),
      } };
    })
    .addNode('check', async (task: CheckTask): Promise<Partial<Story>> => ({ checkResults: [await examined(task.check, task.sha, task.cycle)] }), policy)
    .addNode('qa', async (task: QaTask): Promise<Partial<Story>> => {
      const { verdict, notes, manual } = await ports.qa(task.sha, task.criteria, task.cycle);
      return { qaVerdicts: [{ sha: task.sha, verdict, notes: notes.slice(0, logLimit), ...(manual?.length ? { manual } : {}) }] };
    }, policy)
    .addNode('look', async (task: ReviewTask): Promise<Partial<Story>> => {
      if (!ports.look) throw new Error('No look port');
      const { verdict, notes, visits } = await ports.look(task.sha, task.cycle);
      return { lookVerdicts: [{ sha: task.sha, verdict, notes: notes.slice(0, logLimit), ...(visits?.length ? { visits } : {}) }] };
    }, policy)
    .addNode('proportionality', async (task: ReviewTask): Promise<Partial<Story>> => {
      if (!ports.proportionality) throw new Error('No proportionality port');
      return { reviews: [{ ...await ports.proportionality(task.sha, task.cycle), sha: task.sha }] };
    }, policy)
    .addNode('synthesis', synthesize)
    .addEdge(START, 'enter')
    .addConditionalEdges('enter', (state: Story) => state.brief.candidate ? examine(state) : state.brief.baseline ? 'baseline' : 'dev',
      ['baseline', 'dev', 'check', 'qa', 'look', 'proportionality', 'synthesis'])
    .addEdge('baseline', 'dev')
    .addConditionalEdges('dev', (state: Story) => {
      if (state.outcome) return END;
      return state.candidateSha ? examine(state) : 'dev';
    }, ['dev', 'check', 'qa', 'look', 'proportionality', 'synthesis', END])
    .addEdge('check', 'synthesis')
    .addEdge('qa', 'synthesis')
    .addEdge('look', 'synthesis')
    .addEdge('proportionality', 'synthesis')
    .addConditionalEdges('synthesis', (state: Story) => state.outcome ? END : 'dev', ['dev', END])
    .compile({ checkpointer });
}

export type StoryGraph = ReturnType<typeof buildStoryGraph>;

export type ThreadStatus = 'absent' | 'unfinished' | 'finished';

function threadConfig(threadId: string) {
  return { configurable: { thread_id: threadId } };
}

export async function threadStatus(graph: StoryGraph, threadId: string): Promise<ThreadStatus> {
  const snapshot = await graph.getState(threadConfig(threadId));
  if (!snapshot.values.brief) return 'absent';
  return snapshot.next.length ? 'unfinished' : 'finished';
}

/**
 * Starts a thread with a brief, or resumes it from its last checkpoint with no brief.
 * A finished thread returns its stored outcome without running any node.
 */
export async function runStory(graph: StoryGraph, threadId: string, brief?: StoryBrief): Promise<StoryOutcome> {
  const config = { ...threadConfig(threadId), durability: 'sync' as const };
  const status = await threadStatus(graph, threadId);
  if (status === 'absent' && !brief) throw new Error('No checkpoint to resume for ' + threadId);
  if (status !== 'absent' && brief) throw new Error('Thread ' + threadId + ' already started');
  const values = status === 'finished'
    ? (await graph.getState(threadConfig(threadId))).values
    : await graph.invoke(brief ? { brief } : null, config);
  if (!values.outcome) throw new Error('Story graph ended without an outcome');
  return values.outcome;
}
