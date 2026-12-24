// Pure gates of the controller. Each returns a GateDecision that the controller journals as
// `gate.decided`, so a refusal shows in the trace at the same level as a success.
import type { Comment, Issue, OpenedIssue } from './github.js';
import type { Project } from './config.js';
import type { Decision, Lot, Recovery, Run } from './state.js';

export type Verdict = 'allowed' | 'refused' | 'deferred';

export interface GateDecision {
  gate: 'admission' | 'answer' | 'publication' | 'effect' | 'breaker' | 'plan' | 'budget' | 'approval' | 'decision' | 'change' | 'resume' | 'merge' | 'promotion';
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
  if (createdAt !== Date.parse(comment.updatedAt)) return decision(gate, 'unedited-command', 'refused', 'An edited command is never executed; post it again in a new comment.');
  return decision(gate, 'maintainer-command', 'allowed', 'Authorised maintainer command.');
}

/** Neon explains a refusal to the maintainer only: nobody else can make it post, and quoting a command asks for nothing. */
export function explainsRefusal(project: Project, comment: Comment, refusal: GateDecision): boolean {
  return comment.authorType === 'User' && project.actorIds.includes(comment.authorId) && /^\s*\/neon\b/.test(comment.body)
    && refusal.rule !== 'after-activation';
}

/** Whether an issue of the front desk is a request to carry out: somebody allowed to ask opened it since Neon reads the desk. */
export function requestGate(desk: Project, activatedAt: number, issue: OpenedIssue): GateDecision {
  const target = 'issue:' + issue.number;
  if (issue.authorType !== 'User' || !desk.actorIds.includes(issue.authorId)) {
    return decision('admission', 'maintainer-id', 'refused', 'The author is not an authorised maintainer.', { target: 'user:' + issue.authorId });
  }
  if (Date.parse(issue.createdAt) < activatedAt) {
    return decision('admission', 'after-activation', 'refused', 'The issue is older than the front desk; `/neon start` on it starts it.', { target });
  }
  return decision('admission', 'maintainer-request', 'allowed', 'An authorised maintainer opened the request.', { target });
}

/** Commands on lots live on the steering issue of the lot. */
export function steeringGate(steering: { lot: string } | undefined): GateDecision {
  return steering ? decision('admission', 'steering-issue', 'allowed', 'The issue steers lot ' + steering.lot + '.')
    : decision('admission', 'steering-issue', 'refused', 'This command only works on a steering issue.');
}

/** An issue steers one lot after another; the next one waits for the approved one to end. A story of a lot steers none. */
export function lotStartGate(issueNumber: number, active: Run | undefined, lots: Lot[], issue?: Issue): GateDecision {
  const target = 'issue:' + issueNumber;
  const owner = lots.find((lot) => lot.steeringIssue !== issueNumber && lot.stories.some((story) => story.issue === issueNumber));
  if (owner) {
    return decision('admission', 'story-issue', 'refused',
      'The issue is a story of lot ' + owner.lot + '@v' + owner.version + '; its commands go on #' + owner.steeringIssue + '.', { target });
  }
  const approved = lots.find((lot) => lot.steeringIssue === issueNumber && lot.status === 'approved');
  if (approved) {
    return decision('admission', 'lot-in-progress', 'refused', 'Lot ' + approved.lot + '@v' + approved.version + ' is approved and not finished.', { target });
  }
  return issueGate(issueNumber, active, issue);
}

/** Whether `/neon execute <lot>@v<version>` names the lot that waits for an approval. Whether it drifted is read apart. */
export function approvalGate(facts: {
  steeringLot: string; lot: string; version: number; found: Lot | undefined; latest: Lot | undefined; active: Run | undefined; profiles: string[];
}): GateDecision {
  const { found, latest, active } = facts;
  const target = facts.lot + '@v' + facts.version;
  const refused = (rule: string, reason: string) => decision('approval', rule, 'refused', reason, { target });
  if (facts.lot !== facts.steeringLot) return refused('lot-known', 'This issue steers lot ' + facts.steeringLot + ', not ' + facts.lot + '.');
  if (!found || !latest) return refused('lot-known', 'There is no ' + target + '.');
  if (found.version !== latest.version) return refused('lot-version', target + ' was replaced by v' + latest.version + '.');
  if (found.status === 'approved' || found.status === 'done') return refused('one-admission', target + ' is already ' + found.status + '.');
  if (found.status === 'stale') return refused('lot-version', target + ' no longer matches its issues; prepare a new lot with `/neon start`.');
  if (!facts.profiles.includes(found.route)) return refused('profile', 'This project does not allow the ' + found.route + ' profile.');
  if (found.status === 'proposing') return decision('approval', 'lot-published', 'deferred', target + ' is not confirmed on GitHub yet; the approval waits for it.', { target });
  if (active && active.runId !== found.runId) return refused('one-run-per-issue', 'Another run is active on this issue (' + active.status + ').');
  return decision('approval', 'lot-unchanged', 'allowed', target + ' is the latest version and its issues are unchanged.', { target });
}

/** Whether an autonomous project starts a lot by itself. `lots` and `stories` count the whole request, this lot included. */
export function unattendedGate(facts: { lot: string; humanStops: string[]; lots: number; stories: number; budgets: { lotsPerInstruction: number; storiesPerInstruction: number } }): GateDecision {
  const { lot: target, humanStops, lots, stories, budgets: { lotsPerInstruction, storiesPerInstruction } } = facts;
  const deferred = (rule: string, reason: string, extra: Partial<GateDecision> = {}) => decision('approval', rule, 'deferred', reason, { target, ...extra });
  if (humanStops.length) return deferred('human-stop', 'The project contract keeps ' + humanStops.join(', ') + ' for you.');
  if (lots > lotsPerInstruction) {
    return deferred('lots-per-instruction', 'This is lot ' + lots + ' of the same request; Neon goes up to ' + lotsPerInstruction + ' by itself.', { limit: lotsPerInstruction, counters: { lots } });
  }
  if (stories > storiesPerInstruction) {
    return deferred('stories-per-instruction', 'The request reaches ' + stories + ' stories; Neon goes up to ' + storiesPerInstruction + ' by itself.', { limit: storiesPerInstruction, counters: { stories } });
  }
  return decision('approval', 'unattended', 'allowed', 'The project is autonomous and the lot stays within the limits of one request.', { target, counters: { lots, stories } });
}

export function decisionGate(found: Decision | undefined, decisionId: string, option: string, at: number): GateDecision {
  const target = decisionId;
  if (!found || at < found.createdAt) return decision('decision', 'decision-id', 'refused', 'There is no open decision ' + decisionId + ' on this issue.', { target });
  if (found.option !== undefined) return decision('decision', 'decision-open', 'refused', decisionId + ' is already answered: ' + found.option + '.', { target });
  if (!found.options.includes(option)) {
    return decision('decision', 'decision-option', 'refused', 'The options of ' + decisionId + ' are: ' + found.options.join(', ') + '.', { target });
  }
  return decision('decision', 'decision-option', 'allowed', decisionId + ' is answered: ' + option + '.', { target });
}

/** Whether a story can still change: until its merge, whatever its run does meanwhile. */
export function changeGate(run: Run | undefined, merged: boolean): GateDecision {
  if (!run?.story || run.status === 'closed') {
    return decision('change', 'open-story', 'refused', 'No story is in progress here. Ask for a change of merged work in a new issue.');
  }
  const target = 'story:' + run.story.key;
  if (merged) {
    return decision('change', 'not-merged', 'refused', 'Pull request #' + run.prNumber + ' is already merged. Ask for this change in a new issue.', { target });
  }
  return decision('change', 'open-story', 'allowed', run.story.key + ' is not merged yet.', { target });
}

/** Items only a human can do: `- [ ] 👤 …` in an issue. */
export function openHumanItems(body: string): number {
  return [...body.matchAll(/^\s*[-*] \[ \] *👤/gmu)].length;
}

export interface MergeFacts {
  /** SHA the checks passed on, and what the pull request holds now. */
  verifiedSha?: string;
  headSha: string;
  /** Integration head the checks ran against, and the current one. */
  checkedAgainst?: string;
  integrationHead: string;
  issuesOpen: boolean;
  pendingDecisions: string[];
  humanItems: number;
  /** Set while the maintainer still merges: stories merged so far, and how many the project asks for. */
  calibration?: { merged: number; limit: number };
}

/** Everything Neon's own merge depends on. `deferred` waits for a human, `refused` for a state that must change. */
export function mergeGate(facts: MergeFacts): GateDecision {
  const target = 'branch:neon/integration';
  const merge = (rule: string, verdict: Verdict, reason: string, extra: Partial<GateDecision> = {}) => decision('merge', rule, verdict, reason, { target, ...extra });
  if (!facts.verifiedSha || facts.headSha !== facts.verifiedSha) return merge('verified-sha', 'refused', 'The pull request head is not the verified SHA.');
  if (facts.checkedAgainst !== facts.integrationHead) return merge('base-unmoved', 'refused', 'The integration branch moved since the checks ran.');
  if (!facts.issuesOpen) return merge('open-issue', 'refused', 'The steering issue or the story issue is closed.');
  if (facts.pendingDecisions.length) return merge('decision-pending', 'deferred', 'Waiting for ' + facts.pendingDecisions.join(', ') + '.');
  if (facts.humanItems) {
    return merge('human-item', 'deferred', 'An issue still has an unchecked 👤 item.', { counters: { items: facts.humanItems } });
  }
  if (facts.calibration) {
    const { merged, limit } = facts.calibration;
    return merge('calibration', 'deferred', 'Calibration: the maintainer merges this story.', { limit, counters: { merged } });
  }
  return merge('verified-sha', 'allowed', 'The verified SHA is the head and the integration branch has not moved.');
}

/** Whether the base branch may move to the commit called `name`: only forward, and only to what the integration branch already holds. */
export function promotionGate(facts: { name: string; baseRef: string; onIntegration: boolean; onBase: boolean; forward: boolean }): GateDecision {
  const { name, baseRef } = facts;
  const target = 'branch:' + baseRef;
  const refused = (rule: string, reason: string) => decision('promotion', rule, 'refused', reason, { target });
  if (!facts.onIntegration) return refused('on-integration', name + ' is not on `neon/integration`.');
  if (facts.onBase) return refused('already-promoted', '`' + baseRef + '` already holds ' + name + '.');
  if (!facts.forward) {
    return refused('fast-forward', '`' + baseRef + '` holds commits that ' + name + ' does not. Merge `' + baseRef
      + '` into `neon/integration`, then promote that commit by its full SHA.');
  }
  return decision('promotion', 'fast-forward', 'allowed', '`' + baseRef + '` moves forward to ' + name + '.', { target });
}

/** `/neon promote <lot>@v<N>`: only a finished lot names one commit. `left`: its stories not merged yet. */
export function finishedLotGate(name: string, found: Lot | undefined, left: string[]): GateDecision {
  const target = 'lot:' + name;
  if (!found) return decision('promotion', 'lot-known', 'refused', 'There is no ' + name + '.', { target });
  if (found.status !== 'done') {
    return decision('promotion', 'lot-done', 'refused', name + ' is not finished' + (left.length ? ': ' + left.join(', ') + (left.length > 1 ? ' are' : ' is') + ' not merged yet' : '')
      + '. Neon says so on this issue when it is.', { target });
  }
  return decision('promotion', 'lot-done', 'allowed', name + ' is finished.', { target });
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

/** Blocks that say somebody else acted, or that trying again changes nothing: only the maintainer can tell what to do. */
const maintainerBlocks = ['pr-closed', 'pr-head', 'pr-unknown', 'merge-proof', 'integration-missing', 'budget'];

/** What an autonomous project does about a blocked run: try again once, then have the `user` role reduce or drop the story. */
export function recoveryOf(run: Run, rule = ''): Recovery['by'] | undefined {
  // A red integration branch belongs to the circuit breaker.
  if (run.baseRed || maintainerBlocks.includes(rule)) return undefined;
  const again = rule === 'merge-conflict' ? 'conflict' : 'retry';
  if (!run.recovered?.includes(again)) return again;
  return run.story && ['story', 'merge-conflict'].includes(rule) ? 'user' : undefined;
}

/** The checks fail on the integration branch itself and one story could not repair it. */
export function redIntegrationBreaker(runs: Run[], since: number): GateDecision {
  const red = runs.filter((run) => run.status === 'blocked' && run.baseRed && run.updatedAt > since).length;
  return red
    ? decision('breaker', 'integration-red', 'refused', 'The checks fail on neon/integration and the story could not repair it.', { counters: { red } })
    : decision('breaker', 'integration-red', 'allowed', 'No story is blocked by a red integration branch.');
}

/** More than `limit` runs blocked since the operator last resumed Neon pauses it. */
export function blockedRunsBreaker(runs: Run[], since: number, limit = 3): GateDecision {
  const blocked = runs.filter((run) => run.status === 'blocked' && run.updatedAt > since).length;
  return blocked > limit
    ? decision('breaker', 'blocked-runs', 'refused', blocked + ' runs blocked at once; Neon pauses until the operator resumes it.', { limit, counters: { blocked } })
    : decision('breaker', 'blocked-runs', 'allowed', 'Blocked runs within the limit.', { limit, counters: { blocked } });
}
