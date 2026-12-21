// Pure gates of the controller. Each returns a GateDecision that the controller journals as
// `gate.decided`, so a refusal shows in the trace at the same level as a success.
import type { Comment, Issue } from './github.js';
import type { Project } from './config.js';
import type { Run } from './state.js';

export type Verdict = 'allowed' | 'refused' | 'deferred';

export interface GateDecision {
  gate: 'admission' | 'answer' | 'publication' | 'effect' | 'breaker' | 'plan' | 'budget';
  rule: string;
  verdict: Verdict;
  reason: string;
  limit?: number;
  counters?: Record<string, number>;
  target?: string;
}

function decision(gate: GateDecision['gate'], rule: string, verdict: Verdict, reason: string,
  extra: Partial<GateDecision> = {}): GateDecision {
  return { gate, rule, verdict, reason, ...extra };
}

/** Looks like an attempt at a Neon command, parsed or not (quoted, indented, malformed). */
export function mentionsCommand(body: string): boolean {
  return /\/neon\b/.test(body);
}

/**
 * Who may issue a command, and when. `parsed` is false for a body that mentions a command without
 * being one (quoted, indented, extra text on the first line).
 */
export function commandGate(project: Project, activatedAt: number, comment: Comment, parsed: boolean): GateDecision {
  const gate = 'admission';
  const createdAt = Date.parse(comment.createdAt);
  if (!parsed) return decision(gate, 'command-syntax', 'refused', 'The comment mentions /neon without a valid command on its first line.');
  if (comment.authorType !== 'User') return decision(gate, 'human-author', 'refused', 'Commands from bots and apps are ignored.');
  if (!project.actorIds.includes(comment.authorId)) {
    return decision(gate, 'maintainer-id', 'refused', 'The author is not an authorised maintainer.', { target: 'user:' + comment.authorId });
  }
  if (createdAt < activatedAt) return decision(gate, 'after-activation', 'refused', 'The command predates the controller activation.');
  if (createdAt !== Date.parse(comment.updatedAt)) return decision(gate, 'unedited-command', 'refused', 'An edited command is never executed.');
  return decision(gate, 'maintainer-command', 'allowed', 'Authorised maintainer command.');
}

export function issueGate(issueNumber: number, existing: Run | undefined, issue?: Issue): GateDecision {
  const target = 'issue:' + issueNumber;
  if (existing) return decision('admission', 'one-run-per-issue', 'refused', 'The issue already has a run (' + existing.status + ').', { target });
  if (!issue || issue.isPullRequest || issue.state !== 'open') return decision('admission', 'open-issue', 'refused', 'Only an open issue can start a run.', { target });
  return decision('admission', 'open-issue', 'allowed', 'The issue is open and has no run.', { target });
}

export function answerGate(run: Run | undefined, questionId: string, published: boolean): GateDecision {
  if (!run || run.status !== 'waiting_input') return decision('answer', 'open-question', 'refused', 'No run on this issue is waiting for an answer.');
  if (run.questionId !== questionId) {
    return decision('answer', 'question-id', 'refused', 'The answer names ' + questionId + ' but the open question is ' + run.questionId + '.');
  }
  if (!published) return decision('answer', 'question-published', 'deferred', 'The question is not confirmed on GitHub yet; the answer waits for it.');
  return decision('answer', 'question-id', 'allowed', 'Answer to the open question.', { target: questionId });
}

/** Exact-SHA rule: only the verified candidate is pushed, and only while the issue is open. */
export function publicationGate(run: Run, issueOpen: boolean): GateDecision {
  const target = 'branch:' + run.branch;
  if (!issueOpen) return decision('publication', 'open-issue', 'refused', 'The issue is no longer open.', { target });
  if (!run.verifiedSha || run.verifiedSha !== run.candidateSha) {
    return decision('publication', 'verified-sha', 'refused', 'The candidate is not the verified SHA.', { target });
  }
  return decision('publication', 'verified-sha', 'allowed', 'The verified SHA is the candidate.', { target });
}

/** More than `limit` runs blocked since the operator last resumed Neon pauses it. */
export function blockedRunsBreaker(runs: Run[], since: number, limit = 3): GateDecision {
  const blocked = runs.filter((run) => run.status === 'blocked' && run.updatedAt > since).length;
  return blocked > limit
    ? decision('breaker', 'blocked-runs', 'refused', blocked + ' runs blocked at once; Neon pauses until the operator resumes it.', { limit, counters: { blocked } })
    : decision('breaker', 'blocked-runs', 'allowed', 'Blocked runs within the limit.', { limit, counters: { blocked } });
}
