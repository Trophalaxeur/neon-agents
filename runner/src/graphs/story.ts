// Story compute graph: dev → [checks ∥ qa] → synthesis → back to dev (at most fixCycles) → typed outcome.
// The graph never waits for a human and never writes to GitHub: the lifecycle records its outcome.
import { Annotation, END, Send, START, StateGraph, type RetryPolicy } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';

export interface CheckSpec {
  name: string;
  run: string;
  blocking: boolean;
}

export interface StoryBrief {
  runId: string;
  baseSha: string;
  criteria: string[];
  checks: CheckSpec[];
  qa: boolean;
  fixCycles: number;
}

export type DevResult =
  | { kind: 'candidate'; sha: string }
  | { kind: 'needs_input'; question: string }
  | { kind: 'blocked'; reason: string };

export interface CheckResult {
  name: string;
  sha: string;
  passed: boolean;
  blocking: boolean;
  log: string;
}

export interface QaVerdict {
  sha: string;
  verdict: 'pass' | 'concerns';
  notes: string;
}

export type StoryOutcome =
  | { kind: 'candidate'; sha: string; cycles: number; checks: CheckResult[]; qa: QaVerdict[] }
  | { kind: 'needs_input'; question: string; cycles: number }
  | { kind: 'blocked'; reason: string; cycles: number };

export interface DevInput {
  brief: StoryBrief;
  cycle: number;
  previousSha?: string;
  feedback: string[];
}

/** Side effects of the graph nodes: worker calls in production, scripted in simulation. */
export interface StoryPorts {
  dev(input: DevInput): Promise<DevResult>;
  check(check: CheckSpec, sha: string): Promise<{ passed: boolean; log: string }>;
  qa(sha: string, criteria: string[]): Promise<{ verdict: 'pass' | 'concerns'; notes: string }>;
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
}

interface QaTask {
  sha: string;
  criteria: string[];
}

const logLimit = 4000;

function last<T>(_previous: T, next: T): T {
  return next;
}

const StoryState = Annotation.Root({
  brief: Annotation<StoryBrief>(),
  cycle: Annotation<number>({ reducer: last, default: () => 0 }),
  candidateSha: Annotation<string | undefined>({ reducer: last, default: () => undefined }),
  feedback: Annotation<string[]>({ reducer: last, default: () => [] }),
  checkResults: Annotation<CheckResult[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  qaVerdicts: Annotation<QaVerdict[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  outcome: Annotation<StoryOutcome | undefined>({ reducer: last, default: () => undefined }),
});

type Story = typeof StoryState.State;

function synthesize(state: Story): Partial<Story> {
  const { brief, cycle, candidateSha } = state;
  if (!candidateSha) throw new Error('Synthesis reached without a candidate');
  const results = brief.checks.map((check) => {
    const result = state.checkResults.find((item) => item.name === check.name && item.sha === candidateSha);
    if (!result) throw new Error('Missing result for check ' + check.name + ' on ' + candidateSha);
    return result;
  });
  const qa = state.qaVerdicts.filter((item) => item.sha === candidateSha);
  const failed = results.filter((item) => item.blocking && !item.passed);
  if (!failed.length) return { outcome: { kind: 'candidate', sha: candidateSha, cycles: cycle, checks: results, qa } };
  if (cycle > brief.fixCycles) {
    return { outcome: {
      kind: 'blocked', cycles: cycle,
      reason: 'Blocking checks still fail after ' + brief.fixCycles + ' corrections: ' + failed.map((item) => item.name).join(', '),
    } };
  }
  // QA stays advisory: its notes help the next attempt but never trigger a correction on their own.
  const notes = qa.filter((item) => item.verdict === 'concerns').map((item) => 'qa: ' + item.notes);
  return { feedback: failed.map((item) => item.name + ': ' + item.log).concat(notes) };
}

export function buildStoryGraph(ports: StoryPorts, checkpointer: BaseCheckpointSaver, options: StoryGraphOptions = {}) {
  const policy = { retryPolicy: options.retry ?? { maxAttempts: 2 }, timeout: options.timeoutMs ?? 15 * 60_000 };
  return new StateGraph(StoryState)
    .addNode('dev', async (state: Story): Promise<Partial<Story>> => {
      const cycle = state.cycle + 1;
      const result = await ports.dev({ brief: state.brief, cycle, previousSha: state.candidateSha, feedback: state.feedback });
      if (result.kind === 'candidate') return { cycle, candidateSha: result.sha, feedback: [] };
      if (result.kind === 'needs_input') return { cycle, outcome: { kind: 'needs_input', question: result.question, cycles: cycle } };
      return { cycle, outcome: { kind: 'blocked', reason: result.reason, cycles: cycle } };
    })
    .addNode('check', async (task: CheckTask): Promise<Partial<Story>> => {
      const { passed, log } = await ports.check(task.check, task.sha);
      return { checkResults: [{
        name: task.check.name, sha: task.sha, passed, blocking: task.check.blocking, log: log.slice(-logLimit),
      }] };
    }, policy)
    .addNode('qa', async (task: QaTask): Promise<Partial<Story>> => {
      const { verdict, notes } = await ports.qa(task.sha, task.criteria);
      return { qaVerdicts: [{ sha: task.sha, verdict, notes: notes.slice(0, logLimit) }] };
    }, policy)
    .addNode('synthesis', synthesize)
    .addEdge(START, 'dev')
    .addConditionalEdges('dev', (state: Story) => {
      if (state.outcome) return END;
      const sha = state.candidateSha;
      if (!sha) throw new Error('Dev finished without a candidate or an outcome');
      const sends: Send[] = state.brief.checks.map((check) => new Send('check', { check, sha }));
      if (state.brief.qa) sends.push(new Send('qa', { sha, criteria: state.brief.criteria }));
      return sends.length ? sends : 'synthesis';
    }, ['check', 'qa', 'synthesis', END])
    .addEdge('check', 'synthesis')
    .addEdge('qa', 'synthesis')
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
