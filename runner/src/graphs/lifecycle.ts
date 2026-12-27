// Homemade lifecycle around the story graph: the graph computes, the lifecycle records and acts.
// One story attempt = one graph thread (attempt id = thread id). The outcome is recorded once, in the
// same transaction as the run transition and its outbox effect, so a restart at any point never
// duplicates a candidate, a push or a question.
import type { Attempt, Run, State } from '../state.js';
import { runStory, threadStatus, type StoryBrief, type StoryGraph, type StoryOutcome } from './story.js';

const stage = 'story';

export class StoryLifecycle {
  constructor(
    private readonly state: State,
    private readonly graph: StoryGraph,
    private readonly briefFor: (run: Run) => StoryBrief,
    private readonly now: () => number = Date.now,
  ) {}

  /** Opens a story attempt for a queued run and returns its thread id. */
  begin(run: Run): string {
    const previous = this.state.listAttempts(run.runId).filter((attempt) => attempt.stage === stage).length;
    const attemptId = stage + ':' + run.runId + ':' + (previous + 1);
    const at = this.now();
    this.state.tx(() => {
      this.state.saveRun({ ...run, stage, status: 'running', updatedAt: at });
      this.state.addAttempt({ attemptId, runId: run.runId, stage, startedAt: at });
    });
    return attemptId;
  }

  /** Runs or resumes the open story attempt of a run, then records its outcome. */
  async drive(runId: string): Promise<StoryOutcome | undefined> {
    const attempt = this.openAttempt(runId);
    if (!attempt) return undefined;
    const run = this.requireRun(runId);
    const absent = await threadStatus(this.graph, attempt.attemptId) === 'absent';
    const outcome = await runStory(this.graph, attempt.attemptId, absent ? this.briefFor(run) : undefined);
    this.record(attempt, outcome);
    return outcome;
  }

  /** After a restart: every story attempt still open is resumed from its last checkpoint. */
  async recover(): Promise<StoryOutcome[]> {
    const open = this.state.listAttempts().filter((attempt) => attempt.stage === stage && attempt.endedAt === undefined);
    const outcomes: StoryOutcome[] = [];
    for (const attempt of open) {
      const outcome = await this.drive(attempt.runId);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  private openAttempt(runId: string): Attempt | undefined {
    return this.state.listAttempts(runId).find((attempt) => attempt.stage === stage && attempt.endedAt === undefined);
  }

  private requireRun(runId: string): Run {
    const run = this.state.getRun(runId);
    if (!run) throw new Error('Unknown run ' + runId);
    return run;
  }

  private record(attempt: Attempt, outcome: StoryOutcome): void {
    const at = this.now();
    this.state.tx(() => {
      const current = this.state.getAttempt(attempt.attemptId);
      if (current?.endedAt !== undefined) return;
      this.state.saveAttempt({ ...attempt, endedAt: at, outcome: outcome.kind });
      const run = this.requireRun(attempt.runId);
      const effect = { runId: run.runId, status: 'pending' as const, attempts: 0, nextAt: at };
      if (outcome.kind === 'candidate') {
        // The checks ran on this exact SHA: it is the verified candidate the publication gate expects.
        this.state.saveRun({
          ...run, stage: 'publish', status: 'publishing', candidateSha: outcome.sha, verifiedSha: outcome.sha,
          feedback: undefined, updatedAt: at,
        });
        this.state.addEffect({ ...effect, actionKey: 'push', type: 'push', payload: {} });
      } else if (outcome.kind === 'needs_input') {
        const question = this.state.openQuestion(run.runId, outcome.question, at);
        this.state.addEffect({ ...effect, actionKey: 'question-' + question.questionId, type: 'question', payload: {
          id: question.questionId,
          body: question.questionId + ' · ' + outcome.question + '\n\nReply with `/neon answer ' + question.questionId + ' <answer>`.',
        } });
      } else {
        this.state.saveRun({ ...run, status: 'blocked', feedback: outcome.reason, updatedAt: at });
        this.state.addEffect({ ...effect, actionKey: 'blocked', type: 'comment', payload: {
          body: 'Neon paused this run. ' + outcome.reason + '\nRun: `' + run.runId + '`.',
        } });
      }
    });
  }
}
