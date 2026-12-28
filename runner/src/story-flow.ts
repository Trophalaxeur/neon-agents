// Story lifecycle of an approved lot, homemade around the story graph. One story at a time per lot: its run lives
// on the steering issue, works on the integration branch, and unlocks the next story only when its merge is proven
// on that branch. What GitHub says is read again at every step; nothing here trusts what an agent reports.
import { randomUUID } from 'node:crypto';
import type { AppsResult } from './apps/protocol.js';
import { CandidateRejected, journalDir, storyPolicy, type ChangedFile, type ReadMaterial } from './candidate.js';
import { appNameOf, isAutonomous, type Check, type Project } from './config.js';
import { GraphFlow, lotBase, plainText, type FinishedResult, type FlowContext, type LotBase, type RoleCall, type TurnResult } from './graph-flow.js';
import {
  buildStoryGraph, runStory, threadStatus, type CheckResult, type CheckSpec, type DevInput, type DevResult, type LookVerdict, type StoryBrief, type StoryOutcome, type StoryPorts,
} from './graphs/story.js';
import { GitHubConflictError, GitHubRateLimitError, GitHubTransportError, integrationBranch, type Issue, type IssueDraft, type PullState } from './github.js';
import {
  approvalGate, changeGate, decisionGate, finishedLotGate, mergeGate, openHumanItems, promotionGate, steeringGate, type GateDecision,
} from './guards.js';
import { amendLot, driftedStories, followUpDraft, type RemoteStories } from './lot.js';
import type { App, PlayReport, Visit } from './look.js';
import type { LookOutput, ProportionalityOutput, QaOutput, VisitOutput } from './outputs.js';
import { directPackages, lockFile, manifestFile, newAliases } from './packages.js';
import { changedSettings, commandOf, lostTests, mayWrite, reviewRules, rewrittenTests, rightsFor, silencedTests, type Rights } from './policy.js';
import type { PrepareFlow } from './prepare-flow.js';
import { redact } from './redact.js';
import { hasFindings } from './research.js';
import type { Attempt, Effect, EventInput, InboxItem, Lot, LotStory, Run } from './state.js';
import {
  changeReply, checksLeft, contractLeft, decisionBody, decisionOptions, failedChecks, journalEntry, journalPath, leftToCheck, leftToCorrect, logEnd, lotDoneBody, lotDoneMail, lotLabel, mergedEarlyBody,
  lookDecision, notOnline, onlineLines, promotedBody, qualityDecision, repoUrl, requestDoneBody, resultBody, reviewDecision, storyBranch, storyMerge, storyPull,
  type Delivery, type Deployment, type PromotedStory, type StoryRecord, type StoryReport,
} from './story.js';
import { comparedTests, namedTests, noReport, type TestReport } from './test-report.js';

export const storyProfile = 'story';
/** Refusals by GitHub of a merge every gate allowed (405, 409) before the run is blocked. */
const maxMergeRefusals = 3;
/** Branch names a story may go through (`checkWorkBranch` accepts no more). */
const maxStoryBranches = 9;
/** Times an agent writes the visits of one candidate: they may name something the page does not have. */
export const maxLooks = 2;
/** Times the dev role may ask for packages before it hands a change in. */
const maxInstalls = 5;
/** Packages are taken in the version they had this long before the run: a poisoned one is usually found within days. */
const packageAge = 7 * 24 * 60 * 60_000;
/** Times one version is given to the test environment, when that is what fails. */
const maxDeployments = 3;
const minute = 60_000;
const day = 24 * 60 * minute;
/** Final answers of GitHub to a promotion: missing right or protected branch, unknown commit, not a fast-forward. */
const promotionRefusals = [403, 404, 409, 422];
const outcomeSchema = 'story-outcome@1';
const deploymentArtifact = 'deployment@1';
const installSchema = 'install@1';
/** Blocks about the pull request itself: once it is back in order the run goes on where it was. */
const pullRules = ['pr-closed', 'pr-head', 'merge-refused', 'merge-proof', 'integration-missing', 'github-refused'];

/** A turn that cannot succeed (a check that never runs): the thread ends blocked, with the reason. */
class TurnBlocked extends Error {}

type Installed = Extract<FinishedResult, { outcome: 'packages' }>;

/** A `check@1` result: what a check said of one commit. */
interface CheckedCommit {
  name: string;
  /** Missing in the results stored before the reports of tests. */
  command?: string;
  sha: string;
  passed: boolean;
  log: string;
  tests?: TestReport;
}

/** The verified change, merged with a newer integration head: only the checks run again, and nothing is corrected. */
function rechecks(run: Run): boolean {
  return run.candidateSha !== undefined && run.candidateSha !== run.verifiedSha;
}

/** Sends the story back to the dev role once its pull request is open; requests that pile up are kept. */
function withRework(run: Run, guidance: string): Run {
  return { ...run, rework: (run.rework ? run.rework + '\n\n' : '') + guidance };
}

/** A command Neon gives itself in an autonomous project: the comment that announced it stands for the maintainer's. */
export function ownCommand(run: Run, by: NonNullable<InboxItem['by']>, commentId: number, createdAt: number,
  command: Partial<InboxItem> & Required<Pick<InboxItem, 'command'>>): InboxItem {
  return { repoId: run.repoId, commentId, issueNumber: run.issueNumber, authorId: 0, createdAt, decision: 'ignored', by, runId: run.runId, ...command };
}

/** The stage behind a line of feedback, which starts with the name of a check or of a review. */
function blamed(feedback: string): string[] {
  const name = feedback.slice(0, feedback.indexOf(':'));
  return ['qa', 'look', 'proportionality'].includes(name) ? [name] : ['check:' + name];
}

/** Writes the inbox item with its decision, in the transaction that applies the command. */
type SaveItem = (item: InboxItem) => void;

export class StoryFlow extends GraphFlow {
  constructor(ctx: FlowContext, private readonly prepare: PrepareFlow) {
    super(ctx, { profile: storyProfile, stage: 'story', letter: 's', working: 'running', role: 'story-graph', label: 'story' });
  }

  async dispatch(project: Project): Promise<void> {
    await this.endEmptied(project);
    await this.start(project);
    this.driveRuns(project);
  }

  /** The lot and story of a run. */
  target(run: Run): { lot: Lot; story: LotStory } {
    const named = run.story;
    const lot = named && this.ctx.state.getLot(run.repoId, named.lot, named.version);
    const story = lot?.stories.find((item) => item.key === named?.key);
    if (!lot || !story) throw new Error('Unknown lot story for run ' + run.runId);
    return { lot, story };
  }

  private runsOf(lot: Lot): Run[] {
    return this.ctx.state.listRunsForIssue(lot.repoId, lot.steeringIssue)
      .filter((run) => run.story?.lot === lot.lot && run.story.version === lot.version);
  }

  /** The runs of the request a story belongs to: the preparation of every version of its lot, and the stories. */
  private requestRuns(run: Run): Run[] {
    const [first] = this.chain(this.requireRun(this.target(run).lot.runId));
    return this.ctx.state.listRunsForIssue(run.repoId, run.issueNumber).filter((item) => item.createdAt >= first!.createdAt);
  }

  /**
   * Answers given while the lot was prepared and in its earlier stories count for this one, and so do its own changes.
   * What the maintainer decided to keep is there too, so that no review sends it back again.
   */
  override answers(run: Run) {
    const answered = this.answered(this.requestRuns(run));
    const kept = this.storyRuns(run).flatMap(({ runId }) => this.ctx.state.listDecisions(runId)).filter(({ option }) => option === 'keep')
      .map(({ decisionId, text }) => ({ questionId: decisionId, question: text, answer: 'Keep the change as it is.' }));
    return answered.concat(kept, this.changes(run).map((answer, index) => (
      { questionId: 'C' + (index + 1), question: 'What must change in ' + run.story!.key + '?', answer })));
  }

  private storyRuns(run: Run): Run[] {
    return this.runsOf(this.target(run).lot).filter((item) => item.story!.key === run.story!.key);
  }

  /** What the maintainer, or the `user` role, asked to change in the story, oldest first, over all its runs. */
  private changes(run: Run): string[] {
    const runs = new Set(this.storyRuns(run).map((item) => item.runId));
    return this.ctx.state.listInbox('accepted').flatMap((item) => item.change !== undefined && runs.has(item.runId!) ? [item.change] : []);
  }

  /** Stories whose merge is proven and journaled. */
  private mergedKeys(lot: Lot): Set<string> {
    return new Set(this.runsOf(lot).filter((run) => run.journalSha).map((run) => run.story!.key));
  }

  // Commands of the maintainer on the steering issue.

  private origin(item: InboxItem, name: string, verdict: string): Partial<EventInput> {
    return {
      repoId: item.repoId, issueNumber: item.issueNumber, actor: item.by ?? 'github:' + item.authorId,
      sourceKey: ['comment', item.repoId, item.commentId, name, verdict].join(':'), data: { commentId: item.commentId, command: item.command },
    };
  }

  /** Journals the verdict on a command; a refusal is also explained on the issue, and hands a command of Neon's own over to the maintainer. */
  private judge(item: InboxItem, name: string, decision: GateDecision, save: SaveItem, reply = true,
    run = this.ctx.state.findRun(item.repoId, item.issueNumber)): void {
    this.ctx.gate(decision, run?.status === 'closed' ? undefined : run, this.origin(item, name, decision.verdict));
    if (item.by) {
      save({ ...item, decision: decision.verdict === 'allowed' ? 'accepted' : 'ignored' });
      if (item.by === 'controller' && decision.verdict === 'refused' && reply && run) this.handOver(run, name + '-' + item.commentId, decision.reason);
      return;
    }
    save({
      ...item, decision: decision.verdict === 'allowed' ? 'accepted' : decision.verdict === 'deferred' ? 'deferred_' + name : 'ignored', runId: run?.runId,
      ...(decision.verdict === 'refused' && reply ? { receipt: { reply: decision.reason } } : {}),
    });
  }

  /** From here on an autonomous project needs the maintainer. Called in a transaction. */
  private handOver(run: Run, key: string, reason: string): void {
    if (run.recovery) this.ctx.state.saveRun({ ...run, recovery: undefined });
    this.ctx.effect(run, 'handover-' + key, 'comment', { body: 'Neon cannot go on by itself: this one is for you. ' + reason });
    this.ctx.mail(run, 'handover-' + key, '#' + run.issueNumber + ' needs you', reason);
  }

  /** `/neon execute <lot>@v<N>`: the issues are read again, and an edited lot is proposed again instead. */
  async approve(project: Project, item: InboxItem, save: SaveItem): Promise<void> {
    const { state } = this.ctx;
    const steering = this.steering(project, item.issueNumber);
    const [name, version] = [item.lot!, item.version!];
    const active = state.findRun(project.id, item.issueNumber);
    const lot = state.getLot(project.id, name, version);
    let decision = steeringGate(steering);
    if (steering && decision.verdict === 'allowed') {
      decision = approvalGate({
        steeringLot: steering.lot, lot: name, version, found: lot, latest: state.latestLot(project.id, name),
        active: active?.status === 'closed' ? undefined : active, profiles: project.profiles,
      });
    }
    let remote: RemoteStories | undefined;
    if (lot && decision.verdict === 'allowed') {
      remote = await this.remoteStories(project, lot, new Set());
      const drifted = driftedStories(lot, remote);
      if (drifted.length) {
        decision = { ...decision, rule: 'lot-unchanged', verdict: 'refused', counters: { drifted: drifted.length },
          reason: 'The issues of ' + drifted.join(', ') + ' changed since ' + lotLabel(lot) + ' was proposed.' };
      }
    }
    const base = remote && decision.verdict === 'refused' ? await lotBase(this.ctx.gh, project) : undefined;
    const issue = base ? await this.ctx.gh.issue(project, item.issueNumber) : undefined;
    state.tx(() => {
      if (lot && remote && base && issue) {
        // The refusal is answered by the next version, or by the reason why there is none.
        this.judge(item, 'execute', decision, save, false);
        this.redraft(project, lot, remote, new Set(), issue, base);
        return;
      }
      this.judge(item, 'execute', decision, save);
      if (!lot || decision.verdict !== 'allowed') return;
      const at = this.ctx.now();
      state.saveLot({ ...lot, status: 'approved', approval: { by: item.authorId, at, commentId: item.commentId } });
      const prepared = this.requireRun(lot.runId);
      this.ctx.event('approval.recorded', prepared, { ...this.origin(item, 'execute', 'recorded'), data: {
        lot: lot.lot, version, hash: lot.hash, stories: lot.stories.length, commentId: item.commentId,
      } });
      if (prepared.status === 'closed') return;
      state.saveRun({ ...prepared, status: 'closed', updatedAt: at });
      this.ctx.event('run.finished', prepared, { data: { status: 'closed', reason: 'approved' } });
    });
  }

  /** `/neon answer D<n> <option>`: the merge gate reads it, or the story goes back to the dev role. */
  decide(project: Project, item: InboxItem, save: SaveItem): void {
    const { state } = this.ctx;
    const steering = steeringGate(this.steering(project, item.issueNumber));
    const option = item.answer!.trim().toLowerCase();
    state.tx(() => {
      const found = state.getDecision(item.repoId, item.issueNumber, item.questionId!);
      const decision = steering.verdict === 'allowed' ? decisionGate(found, item.questionId!, option, item.createdAt) : steering;
      this.judge(item, 'decision', decision, save);
      if (!found || decision.verdict !== 'allowed') return;
      state.answerDecision(found, item.commentId, item.createdAt, option);
      const run = this.requireRun(found.runId);
      this.ctx.event('decision.answered', run, { ...this.origin(item, 'decision', 'recorded'), data: { decisionId: found.decisionId, option } });
      const rework = decisionOptions[option]?.rework;
      if (rework && run.status !== 'closed') state.saveRun(withRework(run, rework + ' ' + found.text));
    });
  }

  /**
   * `/neon change <text>`, on the steering issue, the story issue or the pull request: the story goes back to the dev
   * role and keeps its pull request. A run at work ends its pass first; a blocked one waits for `/neon resume`.
   */
  async change(project: Project, item: InboxItem, save: SaveItem): Promise<void> {
    const { state, gh } = this.ctx;
    const found = state.listRuns().find((run) => run.repoId === project.id && run.status !== 'closed' && run.story
      && [run.issueNumber, run.story.issue, run.prNumber].includes(item.issueNumber));
    const merged = found?.prNumber !== undefined && (await gh.pull(project, found.prNumber)).merged;
    state.tx(() => {
      const run = found && this.requireRun(found.runId);
      const decision = changeGate(run, merged);
      if (!run || decision.verdict !== 'allowed') {
        this.judge(item, 'change', decision, save, true, run);
        return;
      }
      this.judge({ ...item, receipt: { reply: changeReply(run, this.speaker('dev')) } }, 'change', decision, save, true, run);
      const text = item.change!;
      this.ctx.event('decision.recorded', run, { ...this.origin(item, 'change', 'recorded'), data: {
        decision: 'change', reason: plainText(text, 500), story: run.story!.key, commentId: item.commentId,
      } });
      // The request answers what Neon was asking about the version it replaces; the next version is reviewed again.
      for (const open of state.listDecisions(run.runId).filter(({ option }) => option === undefined)) {
        state.answerDecision(open, item.commentId, item.createdAt, 'change');
        this.ctx.event('decision.answered', run, { ...this.origin(item, open.decisionId, 'recorded'), data: { decisionId: open.decisionId, option: 'change' } });
      }
      // A blocked story that the `user` role was about to reduce or drop starts again with the maintainer's own words.
      const recovery = run.recovery && { ...run.recovery, by: run.recovery.by === 'user' ? 'retry' as const : run.recovery.by };
      state.saveRun({ ...withRework(run, 'The maintainer read the change and asks for this: ' + text), recovery });
    });
  }

  /** `/neon calibration on|off`: who merges the verified stories of the project. */
  calibrate(project: Project, item: InboxItem, save: SaveItem): void {
    this.ctx.state.tx(() => {
      const decision = steeringGate(this.steering(project, item.issueNumber));
      this.judge(item, 'calibration', decision, save);
      if (decision.verdict === 'allowed') this.ctx.state.setCalibration(project.id, item.calibration!, this.ctx.now(), 'github:' + item.authorId);
    });
  }

  /** `/neon promote <lot>@v<N>` or `<commit>`: only recorded here; `promotions` carries it out, again after a crash if needed. */
  promote(project: Project, item: InboxItem, save: SaveItem): void {
    let decision = steeringGate(this.steering(project, item.issueNumber));
    let commit = item.commit;
    if (decision.verdict === 'allowed' && item.lot) {
      const lot = this.ctx.state.getLot(project.id, item.lot, item.version!);
      const merged = lot ? this.mergedKeys(lot) : new Set<string>();
      decision = finishedLotGate(this.promoted(item), lot, (lot?.stories ?? []).map(({ key }) => key).filter((key) => !merged.has(key)));
      commit = lot && this.lastMerged(lot)?.journalSha;
    }
    if (decision.verdict === 'allowed' && commit) save({ ...item, commit, decision: 'deferred_promote' });
    else this.ctx.state.tx(() => this.judge(item, 'promote', decision, save));
  }

  /** The checks that stopped a story, for the role that decides what to leave out of it. */
  stoppedBy(run: Run): { name: string; log: string }[] {
    const outcome = this.ctx.state.listArtifacts(run.runId).filter((item) => item.schema === outcomeSchema).map((item) => item.content as StoryOutcome).at(-1);
    return outcome?.kind === 'blocked' ? (outcome.failed ?? []).map(({ name, log }) => ({ name, log: logEnd(log) })) : [];
  }

  /** Every story the lot had over its versions, up to this one, and the run that merged it. */
  private deliveries(lot: Lot): Delivery[] {
    const versions = this.prepare.lotsOf(lot.repoId, this.prepare.instruction(this.requireRun(lot.runId))).get(lot.lot)!.filter(({ version }) => version <= lot.version);
    const stories = new Map(versions.flatMap((version) => version.stories.map((story) => [story.key, story] as const)));
    const merged = versions.flatMap((version) => this.runsOf(version)).filter((run) => run.journalSha);
    return [...stories.values()].map((story) => {
      const run = merged.find((run) => run.story!.key === story.key);
      const candidates = run ? this.candidates(run) : [];
      return { story, run, manual: leftToCheck(candidates), contract: leftToCorrect(candidates) };
    });
  }

  /** What nobody in the team can check in what these lots delivered, by story. */
  leftOf(lots: Lot[]): { story: string; items: string[] }[] {
    const last = new Map(lots.map((lot) => [lot.lot, lot]));
    const deliveries = [...last.values()].flatMap((lot) => this.deliveries(lot));
    return [...deliveries.map(({ story, manual }) => ({ story: story.key + ' (' + story.title + ')', items: manual })), { story: 'the whole project', items: contractLeft(deliveries) }]
      .filter(({ items }) => items.length);
  }

  /** The outcomes of a story that ended with a candidate, oldest first; the last one is about the merged SHA. */
  private candidates(run: Run): StoryRecord['candidates'] {
    const outcomes = this.chain(run).flatMap(({ runId }) => this.ctx.state.listArtifacts(runId)).filter((item) => item.schema === outcomeSchema).map((item) => item.content as StoryOutcome);
    const merged = outcomes.findLastIndex((item) => item.kind === 'candidate' && item.sha === run.verifiedSha);
    return (merged < 0 ? outcomes : outcomes.slice(0, merged + 1)).filter((item) => item.kind === 'candidate');
  }

  /** The run whose journal commit was announced when the lot ended: it holds the whole lot. */
  private lastMerged(lot: Lot): Run | undefined {
    return this.deliveries(lot).flatMap(({ run }) => run ?? []).sort((a, b) => a.createdAt - b.createdAt).at(-1);
  }

  /** What a promotion moves the base branch to, as the maintainer named it. */
  private promoted(item: InboxItem): string {
    return '`' + (item.lot ? item.lot + '@v' + item.version : item.commit!.slice(0, 7)) + '`';
  }

  /** Stories that reach the base branch between two commits, oldest first; the first one it already held ends the search. */
  private async promotedStories(project: Project, from: string, to: string): Promise<PromotedStory[]> {
    const { state, gh } = this.ctx;
    const stories: PromotedStory[] = [];
    const merged = state.listRuns(['closed']).filter((run) => run.repoId === project.id && run.mergeSha).sort((a, b) => b.createdAt - a.createdAt);
    for (const run of merged) {
      if (await gh.contains(project, from, run.mergeSha!)) break;
      if (!await gh.contains(project, to, run.mergeSha!)) continue;
      const { lot, story } = this.target(run);
      stories.unshift({ key: story.key, title: story.title, pr: run.prNumber, lot: lotLabel(lot) });
    }
    return stories;
  }

  /**
   * Moves the base branch forward to each commit the maintainer named. The base head is recorded before the write:
   * when the answer of GitHub is lost, the next pass finds the commit on the base and knows this command put it there.
   */
  async promotions(project: Project): Promise<void> {
    for (const item of this.ctx.state.listInbox('deferred_promote')) {
      if (item.repoId !== project.id) continue;
      await this.ctx.contained('promote ' + item.commentId, () => this.moveBase(project, item), (reason) => this.giveUp(item, 'promotion', reason));
    }
  }

  /** GitHub refuses what carrying out a command needs, several times in a row. */
  giveUp(item: InboxItem, gate: 'approval' | 'promotion' | 'resume', refusal: string): void {
    const what = item.lot ? ' ' + item.lot + '@v' + item.version : item.commit ? ' ' + item.commit : '';
    const reason = refusal + ' Put it right on GitHub, then comment `/neon ' + item.command + what + '`.';
    this.ctx.state.tx(() => this.judge(item, item.command!, { gate, rule: 'github-refused', verdict: 'refused', reason }, (decided) => this.ctx.state.putInbox(decided)));
  }

  private async moveBase(project: Project, item: InboxItem): Promise<void> {
    const { state, gh } = this.ctx;
    const commit = item.commit!;
    const save: SaveItem = (decided) => state.saveInbox(decided);
    const [base, integration] = [await gh.branchSha(project, project.baseRef), await gh.branchSha(project, integrationBranch)];
    if (!base) throw new GitHubTransportError('read configured base');
    const onBase = await gh.contains(project, base, commit);
    if (item.promotedFrom === undefined || !onBase) {
      const decision = promotionGate({
        name: this.promoted(item), baseRef: project.baseRef, onBase, onIntegration: integration !== null && await gh.contains(project, integration, commit),
        forward: await gh.contains(project, commit, base),
      });
      if (decision.verdict !== 'allowed') {
        // The maintainer moved the base branch first, by a command or on GitHub: what comes after is still Neon's.
        const beaten = decision.rule === 'already-promoted';
        const lot = beaten ? await this.lotWithin(project, item, commit) : undefined;
        state.tx(() => {
          this.judge(item, 'promote', decision, save, !beaten || !item.by);
          if (lot) this.delivered(project, lot);
        });
        return;
      }
      item.promotedFrom = base;
      state.tx(() => {
        save(item);
        this.ctx.gate(decision, undefined, this.origin(item, 'promote', decision.verdict));
      });
      try {
        await gh.fastForward(project, project.baseRef, commit);
      } catch (error) {
        if (!(error instanceof GitHubTransportError) || error instanceof GitHubRateLimitError || !promotionRefusals.includes(error.status ?? 0)) throw error;
        state.tx(() => this.judge(item, 'promote', { ...decision, rule: 'github-refused', verdict: 'refused',
          reason: 'GitHub refused to move `' + project.baseRef + '` (HTTP ' + error.status + ').' }, save));
        return;
      }
    }
    const reply = promotedBody({
      url: repoUrl(project), baseRef: project.baseRef, name: this.promoted(item), from: item.promotedFrom, to: commit,
      stories: await this.promotedStories(project, item.promotedFrom, commit),
    });
    const lot = await this.lotWithin(project, item, commit);
    state.tx(() => {
      save({ ...item, decision: 'accepted', runId: state.findRun(project.id, item.issueNumber)?.runId, receipt: { reply } });
      this.ctx.event('decision.recorded', undefined, { ...this.origin(item, 'promote', 'recorded'), data: {
        decision: 'promote', reason: item.by ? 'the lot is done' : 'asked by the maintainer', branch: project.baseRef, from: item.promotedFrom, to: commit, commentId: item.commentId,
      } });
      if (lot) this.delivered(project, lot);
    });
    this.ctx.log('promoted', { repoId: project.id, branch: project.baseRef, from: item.promotedFrom, to: commit });
  }

  /** The finished lot that a promotion delivers: the one it names, or the last one of its issue if the commit holds it. */
  private async lotWithin(project: Project, item: InboxItem, commit: string): Promise<Lot | undefined> {
    const { state, gh } = this.ctx;
    if (item.lot) return state.getLot(project.id, item.lot, item.version!);
    const steering = this.steering(project, item.issueNumber);
    const lot = steering && state.latestLot(project.id, steering.lot);
    const last = lot?.status === 'done' ? this.lastMerged(lot)?.journalSha : undefined;
    return last && await gh.contains(project, commit, last) ? lot : undefined;
  }

  /** A lot reached the base branch: that goes to the test environment first, when there is one. Called in a transaction. */
  private delivered(project: Project, lot: Lot): void {
    if (this.ctx.apps) this.ctx.effect(this.requireRun(lot.runId), 'deploy', 'deploy');
    else this.conclude(project, lot);
  }

  /**
   * Gives what the base branch holds now to the test environment, then asks at each pass where it is: a restart of
   * either side changes nothing. A version that does not work is not tried again, a failure of the environment is.
   */
  async deploy(project: Project, run: Run, effect: Effect): Promise<void> {
    const { apps, cfg, gh, state, work } = this.ctx;
    const sha = await gh.branchSha(project, project.baseRef);
    if (!sha) throw new GitHubTransportError('read configured base');
    const name = appNameOf(project);
    const last = effect.attempts >= maxDeployments;
    const wait = (attempts: number, ms = 0) => state.saveEffect({ ...effect, status: 'sending', attempts, nextAt: this.ctx.now() + ms });
    let result: AppsResult = { outcome: 'failed', sha, reason: 'It stopped each time before the end.' };
    try {
      const { contract } = await work.prepareRead(project, run.runId, run.baseSha!);
      if (!contract.app) return this.deployed(project, run, effect);
      if (!apps || !cfg.apps) throw new Error('No test environment is configured');
      const known = await apps({ op: 'status', name, sha });
      if (!known.ok) throw new Error(known.error);
      if (known.state === 'running') return wait(effect.attempts);
      if (known.state === 'finished') result = known.result;
      if (result.outcome === 'failed' && !last) {
        await work.stageApp(project, run.runId, sha, name);
        const packages = contract.packages && work.pathExists(run.runId, sha, lockFile) ? { packages: true as const } : {};
        const asked = await apps({ op: 'deploy', name, sha, app: contract.app, visits: this.lastVisits(state.lotOfRun(run.runId)!), ...packages });
        if (!asked.ok) throw new Error(asked.error);
        return wait(effect.attempts + 1);
      }
    } catch (error) {
      if (error instanceof GitHubTransportError) throw error;
      this.ctx.log('deploy_unconfirmed', { runId: run.runId, reason: error instanceof Error ? error.message : 'unknown' });
      if (!last) return wait(effect.attempts + 1, minute);
      result = { outcome: 'failed', sha, reason: 'It does not answer.' };
    }
    this.deployed(project, run, effect, { url: 'https://' + name + '.' + (cfg.apps?.domain ?? ''), result });
  }

  /** The visits that worked on the last story of a lot: they show the whole of it. */
  private lastVisits(lot: Lot): Visit[] {
    const last = this.lastMerged(lot);
    return (last && this.candidates(last).findLast(({ look }) => look)?.look?.visits) ?? [];
  }

  /** The base branch is online, or cannot be; without a deployment the project has no application. */
  private deployed(project: Project, run: Run, effect: Effect, deployment?: Deployment): void {
    const { state } = this.ctx;
    state.tx(() => {
      state.saveEffect({ ...effect, status: 'done' });
      const outcome = deployment ? { outcome: deployment.result.outcome, sha: deployment.result.sha } : { outcome: 'no application' };
      this.ctx.event('effect.confirmed', run, { data: { actionKey: effect.actionKey, type: effect.type, attempts: effect.attempts, ...outcome } });
      if (deployment) {
        state.addArtifact({ runId: run.runId, stepId: 'deploy', role: 'controller', roleVersion: 'contract@' + project.policySha.slice(0, 12), schema: deploymentArtifact, createdAt: this.ctx.now(), content: deployment });
      }
      if (isAutonomous(project)) this.conclude(project, state.lotOfRun(run.runId)!);
      else if (deployment) this.announce(run, deployment);
    });
    if (deployment) this.ctx.log('deployed', { runId: run.runId, ...deployment.result });
  }

  /** The promotion may have closed the issue already: the address is told there all the same. */
  private announce(run: Run, deployment: Deployment): void {
    this.ctx.effect(run, 'online', 'comment', { body: onlineLines(deployment).join('\n').trim(), onClosed: true });
    if (notOnline(deployment) && !this.alone(run)) this.ctx.mail(run, 'online', '#' + run.issueNumber + ' is on the base branch' + notOnline(deployment), onlineLines(deployment).join('\n'));
  }

  deployment(run: Run): Deployment | undefined {
    return this.ctx.state.listArtifacts(run.runId).find(({ schema }) => schema === deploymentArtifact)?.content as Deployment | undefined;
  }

  /**
   * After the promotion of a lot of an autonomous project: an issue for what is left of the request, or its last word.
   * Everything hangs on the preparation run of the lot, so that two promotions of it conclude once. Called in a transaction.
   */
  private conclude(project: Project, lot: Lot): void {
    if (!isAutonomous(project)) return;
    const { state } = this.ctx;
    if (['follow-up', 'request-done', 'mail-request-done'].some((key) => state.getEffect(lot.runId, key))) return;
    const run = this.requireRun(lot.runId);
    const { lotsPerInstruction, issuesPer24h } = project.budgets;
    if (!lot.later) return this.finishRequest(project, run, lot);
    if (this.prepare.lotsOf(project.id, this.prepare.instruction(run)).size >= lotsPerInstruction) {
      return this.finishRequest(project, run, lot, { stopped: 'One request leads to at most ' + lotsPerInstruction + ' lots by itself.' });
    }
    const refusal = state.reserveBudgets([{ repoId: project.id, kind: 'issue', key: 'follow-up:' + lotLabel(lot), at: this.ctx.now(), runId: run.runId, window: { ms: day, max: issuesPer24h } }]);
    if (refusal) return this.finishRequest(project, run, lot, { stopped: 'The project reached its ' + issuesPer24h + ' issue creations in 24 hours.' });
    this.ctx.effect(run, 'follow-up', 'follow-up');
  }

  /** The issue that carries on with what the lot of this preparation left out. */
  followUpIssue(run: Run): IssueDraft {
    const lot = this.ctx.state.lotOfRun(run.runId)!;
    return followUpDraft(lot, lot.later!, this.prepare.instructionText(run));
  }

  /** The follow-up issue exists: its preparation starts, and the issue of the finished lot closes. Called in a transaction. */
  followedUp(project: Project, run: Run, issue: Issue, base: LotBase): void {
    const { state } = this.ctx;
    const lot = state.lotOfRun(run.runId)!;
    state.settleBudget(project.id, 'issue', 'follow-up:' + lotLabel(lot), 'confirmed');
    // The maintainer may have started it by hand already.
    if (!state.findRun(project.id, issue.number)) {
      const next = this.prepare.newRun(project, issue, base, undefined, this.prepare.instruction(run));
      state.addRun(next);
      this.ctx.event('run.admitted', next, { data: { profile: next.profile, baseSha: next.baseSha, contract: next.specificationsRef, follows: lotLabel(lot) } });
    }
    this.finishRequest(project, run, lot, { followUp: issue.number });
  }

  /** The last comment on a steering issue, which closes with it. The promotion already closed an issue that was its own story. */
  private finishRequest(project: Project, run: Run, lot: Lot, end: { followUp?: number; stopped?: string } = {}): void {
    const lots = [...this.prepare.lotsOf(project.id, this.prepare.instruction(run)).values()]
      .map((versions) => ({ name: versions.at(-1)!.lot, deliveries: this.deliveries(versions.at(-1)!) }));
    const left = checksLeft(lots.flatMap(({ deliveries }) => deliveries));
    const deployment = this.deployment(run);
    const body = requestDoneBody({ baseRef: project.baseRef, lots, later: lot.later, ...(deployment ? { deployment } : {}), ...end });
    if (!lot.stories.some((story) => story.action === 'steering')) this.ctx.effect(run, 'request-done', 'comment', { body, closes: run.issueNumber, closedAs: 'completed' });
    else if (deployment) this.announce(run, deployment);
    // A request of the front desk ends there, with a report and its own mail.
    if (!end.followUp && !this.requireRun(this.prepare.instruction(run)).requestedBy) this.ctx.mail(run, 'request-done', '#' + run.issueNumber + (end.stopped ? ' stops before the end of the request' : ' is done') + notOnline(deployment) + left, body);
  }

  /** The end of a lot is announced: an autonomous project promotes it. Called in the transaction that confirms the comment. */
  effectDone(project: Project, run: Run, effect: Effect, commentId: number): void {
    const { lot, version } = effect.payload;
    if (effect.actionKey !== 'lot-done' || lot === undefined) return;
    this.promote(project, ownCommand(run, 'controller', commentId, this.ctx.now(), { command: 'promote', lot: String(lot), version: Number(version) }),
      (item) => this.ctx.state.putInbox(item));
  }

  /** Blocked runs Neon tries again by itself, a whole pass after the comment that says so. */
  async recover(project: Project, justSent: ReadonlySet<string>): Promise<void> {
    const { state } = this.ctx;
    for (const run of state.listRuns(['blocked'])) {
      if (run.repoId !== project.id || !run.recovery || run.recovery.by === 'user' || justSent.has(run.runId)) continue;
      const commentId = state.getEffect(run.runId, run.recovery.key)?.remoteId;
      if (commentId === undefined) continue;
      const command = ownCommand(run, 'controller', commentId, this.ctx.now(), { command: 'resume' });
      await this.ctx.contained('recover ' + run.runId, () => this.resume(project, command, (item) => state.putInbox(item), false), (reason) => this.giveUp(command, 'resume', reason));
    }
  }

  /** The maintainer merged a story that was stopped, or waited for them: it goes on with the proof of the merge and its journal. */
  takeMerge(run: Run): void {
    this.ctx.state.tx(() => {
      this.ctx.state.saveRun({ ...this.unblocked(run), stage: 'publish', status: 'pr_open' });
      this.ctx.event('run.resumed', run, { data: { cause: 'merged', pr: run.prNumber } });
    });
  }

  private unblocked(run: Run): Run {
    return { ...run, recovery: undefined, feedback: undefined, blockedBy: undefined, blockedFrom: undefined, mergeRefusals: undefined, mergeVerdict: undefined, updatedAt: this.ctx.now() };
  }

  /** What the `user` role decided on a blocked story: less of it, or none. Called in the transaction that confirms its comment. */
  settleBlock(runId: string, item: InboxItem, option: string, reason: string): void {
    const { state } = this.ctx;
    const run = this.requireRun(runId);
    const open = run.status === 'blocked' && run.recovery?.by === 'user';
    state.putInbox({ ...item, decision: open ? 'accepted' : 'ignored' });
    if (!open) return;
    this.ctx.event('decision.recorded', run, { ...this.origin(item, 'block', 'recorded'), data: {
      decision: option, reason: plainText(reason, 500), story: run.story!.key, commentId: item.commentId,
    } });
    if (option === 'reduce') state.saveRun({ ...run, recovery: { ...run.recovery!, by: 'reduced' } });
    // Its issue is closed: the run ends like any blocked run whose issue closes, and the lot goes on without the story.
    else if (run.story!.issue === run.issueNumber) this.ctx.mail(run, 'dropped', '#' + run.issueNumber + ' is dropped', reason);
  }

  /**
   * `/neon resume` on a blocked run. A pull request back in order or an effect GitHub now accepts continues the same
   * run; anything else starts a new run, on a fresh base, that knows why this one stopped.
   */
  async resume(project: Project, item: InboxItem, save: SaveItem, liftedPause: boolean): Promise<void> {
    const { state, gh } = this.ctx;
    const steering = steeringGate(this.steering(project, item.issueNumber));
    const run = state.findRun(project.id, item.issueNumber);
    if (steering.verdict !== 'allowed' || run?.status !== 'blocked') {
      if (liftedPause) save({ ...item, decision: 'accepted' });
      else {
        state.tx(() => this.judge(item, 'resume', steering.verdict !== 'allowed' ? steering : {
          gate: 'resume', rule: 'blocked-run', verdict: 'refused', reason: 'No run is blocked on this issue; there is nothing to resume.',
        }, save));
      }
      return;
    }
    const pull = run.prNumber === undefined ? undefined : await gh.pull(project, run.prNumber);
    const settled = pull && (pull.merged || (pull.state === 'open' && pull.headSha === run.verifiedSha && pullRules.includes(run.blockedBy ?? '')));
    const allowed = (rule: string, reason: string): GateDecision => ({ gate: 'resume', rule, verdict: 'allowed', reason });
    const refused = (rule: string, reason: string): GateDecision => ({ gate: 'resume', rule, verdict: 'refused', reason });
    const cause = this.origin(item, 'resume', 'resumed');
    // The maintainer's own command opens a new round of recoveries.
    const recovered = item.by && run.recovery ? [...(run.recovered ?? []), run.recovery.by] : undefined;
    const continued: Run = { ...this.unblocked(run), recovered };
    if (settled) {
      state.tx(() => {
        this.judge(item, 'resume', allowed('pull-request', 'Pull request #' + run.prNumber + (pull.merged ? ' is merged.' : ' is open on the verified SHA.')), save);
        state.saveRun({ ...continued, stage: 'publish', status: 'pr_open' });
        this.ctx.event('run.resumed', run, { ...cause, data: { cause: 'resume', pr: run.prNumber } });
      });
      return;
    }
    // Somebody else's commit on the branch of the story: sending the push again cannot work, a new run looks into it.
    const remote = run.story && run.blockedBy === 'effect' && !run.publishedSha ? await gh.branchSha(project, run.branch) : null;
    if (run.blockedBy === 'effect' && run.blockedFrom && (remote === null || remote === run.verifiedSha)) {
      const { status, stage } = run.blockedFrom;
      state.tx(() => {
        this.judge(item, 'resume', allowed('blocked-effect', 'The blocked effects are sent again.'), save);
        for (const effect of state.listBlockedEffects(run.runId)) state.saveEffect({ ...effect, status: 'pending', attempts: 0, nextAt: this.ctx.now() });
        state.saveRun({ ...continued, status, stage });
        this.ctx.event('run.resumed', run, { ...cause, data: { cause: 'resume', from: stage } });
      });
      return;
    }
    const open = pull?.state === 'open';
    const limit = project.budgets.prPerStory;
    const problem = open && pull.headSha !== run.publishedSha
      ? refused('pr-head', 'Pull request #' + run.prNumber + ' holds commits Neon did not verify. Merge it yourself, or remove them, then resume.')
      : pull && !open && (run.pulls ?? 0) >= limit
        ? { ...refused('pr-per-story', 'The story used its pull request budget (' + limit + '). Reopen pull request #' + run.prNumber + ', then resume.'), limit }
        : undefined;
    if (problem) {
      state.tx(() => this.judge(item, 'resume', problem, save));
      return;
    }
    const base = run.story ? undefined : await lotBase(gh, project);
    const issue = await gh.issue(project, item.issueNumber);
    state.tx(() => {
      this.judge(item, 'resume', allowed('blocked-run', 'A new run replaces the blocked one.'), save);
      const closed: Run = { ...run, status: 'closed', recovery: undefined, recovered, updatedAt: this.ctx.now(), ...(pull && !open ? { prNumber: undefined, publishedSha: undefined } : {}) };
      state.saveRun(closed);
      this.ctx.event('run.finished', run, { ...cause, data: { status: 'closed', reason: 'resumed' } });
      // The next story of the lot is this one again: `start` opens its run.
      if (!base) return;
      const next = this.prepare.newRun(project, issue, base, closed);
      state.addRun(next);
      this.ctx.event('run.admitted', next, { data: { profile: next.profile, baseSha: next.baseSha, contract: next.specificationsRef, resumedFrom: run.runId } });
    });
  }

  /** Stories of the lot not merged yet, as their issues read now. */
  private async remoteStories(project: Project, lot: Lot, merged: ReadonlySet<string>): Promise<RemoteStories> {
    const remote = new Map<string, Issue>();
    for (const story of lot.stories) if (!merged.has(story.key)) remote.set(story.key, await this.ctx.gh.issue(project, story.issue!));
    return remote;
  }

  /** Replaces a lot whose issues changed by its next version, to approve again. Called in a transaction. */
  private redraft(project: Project, lot: Lot, remote: RemoteStories, merged: ReadonlySet<string>, steering: Issue, base: LotBase): void {
    const { state } = this.ctx;
    const prepared = this.requireRun(lot.runId);
    const run = prepared.status === 'closed' ? this.prepare.newRun(project, steering, base, prepared) : prepared;
    const version = state.latestLot(lot.repoId, lot.lot)!.version + 1;
    const amended = amendLot(lot, { version, runId: run.runId, createdAt: this.ctx.now() }, remote, merged);
    if ('refused' in amended) {
      const last = this.lastMerged(lot);
      if (last && lot.stories.every((story) => merged.has(story.key) || remote.get(story.key)?.state !== 'open')) {
        this.endDropped(project, lot, last);
        return;
      }
      // A proposed lot can still be fixed and approved; an approved one has nothing left that anyone approved.
      if (lot.status === 'approved') state.saveLot({ ...lot, status: 'stale' });
      const body = 'The issues of `' + lotLabel(lot) + '` changed and no new version can be proposed. ' + amended.refused;
      this.ctx.effect(prepared, 'stale-' + this.ctx.now(), 'comment', { body });
      this.ctx.mail(prepared, 'stale-' + this.ctx.now(), lotLabel(lot) + ' cannot go on', body);
      return;
    }
    if (run !== prepared) {
      state.addRun(run);
      this.ctx.event('run.admitted', run, { data: { profile: run.profile, baseSha: run.baseSha, contract: run.specificationsRef, amends: lotLabel(lot) } });
    }
    this.prepare.amend(run, lot, amended.lot);
  }

  /** What was left of the lot is dropped, and so is the approval it may wait for: it ends with what is merged. Called in a transaction. */
  private endDropped(project: Project, lot: Lot, last: Run): void {
    const prepared = this.requireRun(lot.runId);
    if (prepared.status !== 'closed') {
      this.ctx.state.saveRun({ ...prepared, status: 'closed', updatedAt: this.ctx.now() });
      this.ctx.event('run.finished', prepared, { data: { status: 'closed', reason: 'nothing-left' } });
    }
    this.endLot(project, last, lot, last.journalSha!);
  }

  /** Ends the lots proposed again after a merge whose last issues are closed since: nobody approves what is not there. */
  private async endEmptied(project: Project): Promise<void> {
    for (const lot of this.ctx.state.listLots(project.id, 'proposed')) {
      const last = this.lastMerged(lot);
      const active = this.ctx.state.findRun(project.id, lot.steeringIssue);
      if (!last || lot.version !== this.ctx.state.latestLot(project.id, lot.lot)!.version || (active?.status !== 'closed' && active?.runId !== lot.runId)) continue;
      await this.ctx.contained('end ' + lot.runId, async () => {
        if ((await this.ctx.gh.issue(project, lot.steeringIssue)).state !== 'open') return;
        const remote = await this.remoteStories(project, lot, new Set());
        if ([...remote.values()].every(({ state }) => state !== 'open')) this.ctx.state.tx(() => this.endDropped(project, lot, last));
      }, () => undefined);
    }
  }

  // One story: from the approved lot to a run.

  /** Opens the run of the next story of each approved lot with none active. */
  private async start(project: Project): Promise<void> {
    for (const lot of this.ctx.state.listLots(project.id, 'approved')) {
      const prepared = this.requireRun(lot.runId);
      // One mail for each story that waits: the run before it tells them apart.
      await this.ctx.contained('start ' + lot.runId, () => this.startNext(project, lot), (reason) => this.ctx.mail(prepared,
        'start-refused-' + this.ctx.state.findRun(project.id, lot.steeringIssue)?.runId, 'The next story of ' + lotLabel(lot) + ' cannot start', reason + ' Neon keeps trying.'));
    }
  }

  private async startNext(project: Project, lot: Lot): Promise<void> {
    const { state, gh } = this.ctx;
    if (!this.steering(project, lot.steeringIssue) || (state.findRun(project.id, lot.steeringIssue)?.status ?? 'closed') !== 'closed') return;
    const merged = this.mergedKeys(lot);
    const story = lot.stories.find((item) => !merged.has(item.key) && item.deps.every((dep) => merged.has(dep) || !lot.stories.some(({ key }) => key === dep)));
    if (!story) return;
    const steering = await gh.issue(project, lot.steeringIssue);
    if (steering.state !== 'open') return;
    const issue = story.issue === lot.steeringIssue ? steering : await gh.issue(project, story.issue!);
    if (driftedStories({ ...lot, stories: [story] }, new Map([[story.key, issue]])).length) {
      const remote = await this.remoteStories(project, lot, merged);
      const base = await lotBase(gh, project);
      state.tx(() => this.redraft(project, lot, remote, merged, steering, base));
      return;
    }
    const from = await lotBase(gh, project);
    const baseSha = from.ref === integrationBranch ? from.sha : await gh.ensureIntegration(project, from.sha);
    const run = this.newRun(project, lot, story, issue, baseSha);
    const unknown = run.publishedSha ? undefined : await this.unknownPull(project, run, lot, story);
    const { mergeSha } = unknown ?? {};
    const adopted = mergeSha !== undefined && await gh.contains(project, baseSha, mergeSha);
    state.tx(() => {
      state.addRun(run);
      this.ctx.event('run.admitted', run, { data: {
        profile: run.profile, promptVersion: run.promptVersion, lot: lotLabel(lot), story: story.key, issue: story.issue, baseSha,
        baseProven: this.proven(run), contract: run.specificationsRef, resumedFrom: run.resumedFrom,
      } });
      if (from.ref !== integrationBranch) this.ctx.event('decision.recorded', run, { data: { decision: 'create-integration', reason: 'first story of the project', sha: baseSha } });
      if (!unknown) return;
      const name = 'Pull request #' + unknown.number + ' of ' + story.key;
      if (!adopted) {
        this.ctx.block(run, name + (unknown.merged ? ' is merged, but its commit is not on ' + integrationBranch + '.'
          : ' is open, but this state does not know it: an older copy of it was probably restored. Merge the pull request yourself or close it, then reply `/neon resume`.'), 'pr-unknown');
        return;
      }
      const closed: Run = { ...run, status: 'closed', stage: 'merge', prNumber: unknown.number, verifiedSha: unknown.headSha, mergeSha, journalSha: baseSha };
      state.saveRun(closed);
      this.ctx.gate({ gate: 'merge', rule: 'merge-proof', verdict: 'allowed', reason: name + ' was already merged on ' + integrationBranch + '.', target: 'branch:' + integrationBranch }, closed,
        { data: { pr: unknown.number, mergeSha } });
      this.ctx.event('run.finished', closed, { data: { status: 'closed', reason: 'adopted', pr: unknown.number, mergeSha } });
      this.finishLot(project, closed, lot, baseSha);
    });
  }

  /**
   * GitHub may hold work of this story that the state does not know, once an older copy of the state was restored.
   * Returns its merged or open pull request; otherwise the run takes the first branch name that nothing uses.
   */
  private async unknownPull(project: Project, run: Run, lot: Lot, story: LotStory): Promise<PullState | undefined> {
    const { gh } = this.ctx;
    for (let ordinal = (run.pulls ?? 0) + 1; ordinal <= maxStoryBranches; ordinal++) {
      run.branch = storyBranch(lot.lot, lot.version, story.key, ordinal);
      if (ordinal > 1) run.pulls = ordinal - 1;
      try {
        const found = await gh.getOrOpenPull(project, storyPull(run, lot, story), false);
        const pull = found && await gh.pull(project, found.number);
        if (pull && (pull.merged || pull.state === 'open')) return pull;
        if (!pull && !await gh.branchSha(project, run.branch)) return undefined;
      } catch (error) {
        // A pull request Neon did not write uses this branch: it is not ours to touch.
        if (!(error instanceof GitHubConflictError)) throw error;
      }
    }
    return undefined;
  }

  private newRun(project: Project, lot: Lot, story: LotStory, issue: Issue, baseSha: string): Run {
    const at = this.ctx.now();
    const previous = this.runsOf(lot).filter((run) => run.story?.key === story.key).at(-1);
    return {
      runId: randomUUID(), repoId: project.id, issueNumber: lot.steeringIssue, profile: storyProfile, stage: 'story', status: 'queued',
      baseRef: integrationBranch, baseSha, specificationsRef: project.policySha, promptVersion: 'story-1',
      branch: previous?.publishedSha ? previous.branch : storyBranch(lot.lot, lot.version, story.key, (previous?.pulls ?? 0) + 1),
      brief: { title: issue.title.slice(0, 256), body: issue.body.slice(0, 12_000) }, createdAt: at, updatedAt: at,
      story: { lot: lot.lot, version: lot.version, key: story.key, issue: issue.number },
      ...(previous ? {
        resumedFrom: previous.runId, feedback: previous.feedback, prNumber: previous.prNumber, publishedSha: previous.publishedSha, pulls: previous.pulls,
        recovered: previous.recovered,
      } : {}),
    };
  }

  /** The checks passed on this integration head already, journal entries aside. */
  private proven(run: Run): boolean {
    return this.ctx.state.listRuns(['closed']).some((item) => item.repoId === run.repoId && item.integrationProven && item.journalSha === run.baseSha);
  }

  /** What a check said of a commit: this run asked, or the story whose merge made that commit. */
  private resultOn(run: Run, sha: string, check: CheckSpec): CheckedCommit | undefined {
    const { state } = this.ctx;
    const merged = state.listRuns(['closed']).find((item) => item.repoId === run.repoId && item.integrationProven && item.journalSha === sha);
    const results = [{ runId: run.runId, sha }, ...(merged ? [{ runId: merged.runId, sha: merged.verifiedSha }] : [])]
      .flatMap((place) => state.listArtifacts(place.runId).filter(({ schema }) => schema === 'check@1').map(({ content }) => content as CheckedCommit).filter((result) => result.sha === place.sha));
    // The maintainer may have changed the command since: its tests then have other names. It was redacted when it was stored.
    return results.findLast((result) => result.name === check.name && result.command === redact(commandOf(check)));
  }

  /** The verdict of a check on its commit. For a project nobody reads, a check that passes while tests are lost does not pass. */
  private examined(run: Run, { attemptId }: Attempt, check: CheckSpec, cycle: number, { sha, passed, log, tests }: CheckedCommit): Pick<CheckResult, 'passed' | 'log' | 'note'> {
    if (!check.report) return { passed, log };
    if (tests === 'too long') return { passed, log, note: 'too many tests to compare them' };
    const ran = tests?.filter(({ skipped }) => !skipped).length ?? 0;
    const note = tests ? ran + (ran === 1 ? ' test' : ' tests') : noReport;
    const base = rechecks(run) ? run.checkedAgainst! : run.baseSha!;
    const before = cycle ? this.resultOn(run, base, check)?.tests : undefined;
    if (tests && before === 'too long') return { passed, log, note: note + ', too many before this story to compare them' };
    if (!passed || !before || before === 'too long') return { passed, log, note };
    const refuses = this.alone(run) && check.blocking;
    // The maintainer is told about every test, also those of a file the story names.
    const { lost, skipped } = !tests ? { lost: [], skipped: [] }
      : refuses ? lostTests(before, tests, this.ctx.work.stats(run.runId, base, sha), this.announced(run)) : comparedTests(before, tests);
    if (tests && !lost.length && !skipped.length) return { passed, log, note };
    if (!refuses) {
      return { passed, log, note: note + (lost.length ? ', these passed before and do not any more: ' + namedTests(lost) : '') + (skipped.length ? ', these new ones are skipped: ' + namedTests(skipped) : '') };
    }
    const reason = [
      tests ? '' : 'The ' + check.name + ' check wrote no report of its tests, although it wrote one before this story. Something stops it, or changes how it runs.',
      lost.length ? 'Tests that passed before this story are skipped now, or do not run: ' + namedTests(lost) + '. Make them run again as they were.' : '',
      skipped.length ? 'New tests are skipped: ' + namedTests(skipped) + '. Write them so that they run.' : '',
      tests ? 'When the story cannot do without this, ask for it: the answer has to name their file.' : '',
    ].filter(Boolean).join(' ');
    this.ctx.gate({ gate: 'publication', rule: 'lost-tests', verdict: 'refused', reason: plainText(reason, 1000) }, run,
      { stepId: 'check:' + check.name, attemptId, sourceKey: 'tests:' + attemptId, data: { lost: lost.length, skipped: skipped.length } });
    return { passed: false, log: log.trimEnd() + '\n\n' + reason, note };
  }

  // The compute graph of one story.

  protected async drive(project: Project, run: Run, thread: Attempt): Promise<void> {
    const { story } = this.target(run);
    const stop = (reason: string) => this.record(run.runId, thread, { kind: 'blocked', reason, cycles: 0 });
    let material: ReadMaterial;
    try {
      material = await this.ctx.work.prepareRead(project, run.runId, run.baseSha!);
    } catch (error) {
      if (error instanceof GitHubTransportError) throw error;
      stop('Could not read the repository contract v2 and its roles at the policy commit.');
      return;
    }
    if (!material.contract.checks.some((check) => check.blocking)) {
      stop('The repository contract declares no blocking check: nothing could prove a candidate.');
      return;
    }
    const graph = buildStoryGraph(this.ports(project, run, thread, story, material), this.ctx.checkpointer(), { retry: { maxAttempts: 1 } });
    const started = await threadStatus(graph, thread.attemptId) !== 'absent';
    let outcome: StoryOutcome;
    try {
      outcome = await runStory(graph, thread.attemptId, started ? undefined : this.brief(project, run, story, material));
    } catch (error) {
      if (!(error instanceof TurnBlocked)) throw error;
      stop(error.message);
      return;
    }
    this.record(run.runId, thread, outcome, material.contract.calibration);
  }

  private brief(project: Project, run: Run, story: LotStory, { contract }: ReadMaterial): StoryBrief {
    const shared = { runId: run.runId, baseSha: run.baseSha!, criteria: story.criteria, checks: contract.checks };
    if (rechecks(run)) return { ...shared, qa: false, fixCycles: 0, candidate: run.candidateSha! };
    return {
      ...shared, qa: contract.qa, look: contract.app !== undefined, fixCycles: project.budgets.fixCycles,
      baseline: !this.proven(run) || contract.checks.some((check) => check.report && !this.resultOn(run, run.baseSha!, check)),
      ...(run.feedback ? { feedback: [run.feedback] } : {}),
    };
  }

  private ports(project: Project, run: Run, thread: Attempt, story: LotStory, material: ReadMaterial): StoryPorts {
    const { contract } = material;
    // A story and a fix write under the same rights; the route was checked against the project at the approval.
    const rights = rightsFor('story', contract, project.writePaths);
    const answers = this.answers(run);
    const subject = {
      key: story.key, title: story.title, issue: story.issue, size: story.size, criteria: story.criteria, refs: story.refs, text: run.brief.body,
    };
    const inputs = [{ type: 'issue', ref: '#' + story.issue }, { type: 'base', ref: run.baseSha! }, { type: 'contract', ref: project.policySha }];
    const lookedUp = this.prepare.findings(run);
    const shared = { story: subject, base: run.baseSha!, specification: contract.refs, answers, ...(hasFindings(lookedUp) ? { lookedUp } : {}) };
    const changed = (sha: string) => this.ctx.work.stats(run.runId, run.baseSha!, sha);
    const installs = new Map<string, Promise<string | undefined>>();
    /** The installed packages of a commit; what runs in parallel on it shares one installation. */
    const packagesOf = (sha: string): Promise<string | undefined> => {
      const found = installs.get(sha) ?? (!contract.packages || !this.ctx.work.pathExists(run.runId, sha, lockFile) ? Promise.resolve(undefined)
        : this.install(run, thread, 'install-' + sha.slice(0, 10), sha).then(({ installed, key, log }) => {
          if (!installed) throw new TurnBlocked('The packages of commit ' + sha.slice(0, 7) + ' cannot be installed. ' + logEnd(log));
          return key;
        }));
      installs.set(sha, found);
      return found;
    };
    const mayInstall = contract.packages !== undefined && mayWrite(rights, manifestFile);
    return {
      dev: async ({ cycle, feedback }: DevInput): Promise<DevResult> => {
        const last = this.lastInstall(run);
        let packages = last ? last.key : await packagesOf(run.baseSha!);
        let resume = this.lastDevTurn(run, thread, cycle);
        let install: Pick<Installed, 'installed' | 'log'> | undefined;
        for (let round = 1; round <= maxInstalls; round++) {
          const result = await this.roleTurn(project, run, thread, material, {
            name: 'dev', key: 'dev-' + cycle + (round > 1 ? '-i' + round : ''), facts: { size: story.size }, rounds: cycle - 1, resume, packages, mayInstall,
            input: {
              ...shared, writePaths: rights.write, neverWrite: rights.excluded, checks: contract.checks.map(({ name, run: command }) => ({ name, command })), ...(contract.app ? { app: contract.app } : {}),
              ...(mayInstall ? { packages: contract.packages } : {}), ...(install ? { install } : {}), feedback,
            },
            inputs: [...inputs, ...answers.map((item) => ({ type: 'answer', ref: item.questionId })), ...this.given(this.target(run).lot.runId, 'planner', 'research'),
              ...(feedback.length ? [{ type: 'feedback', ref: feedback.length + ' items' }, ...this.given(run.runId, ...feedback.flatMap(blamed))] : []),
              ...(install ? this.given(run.runId, 'install') : [])],
          });
          if (result.kind === 'blocked') return result;
          const { attempt } = result;
          const { message } = result.content as { message: string };
          if (attempt.outcome === 'needs_input') return { kind: 'needs_input', question: message };
          if (attempt.outcome === 'blocked') return { kind: 'blocked', reason: 'The dev agent stopped: ' + plainText(message, 500) };
          const asked = attempt.outcome === 'install';
          const left = await this.leftInCheckout(run, attempt);
          if (!Array.isArray(left)) return left;
          if (!contract.packages || !(asked || left.some(({ path }) => path === manifestFile || path === lockFile))) return this.candidate(run, story, rights, contract.checks, attempt, left);
          const { installed, key, log } = await this.install(run, thread, 'install-c' + cycle + '-' + round);
          if (installed) packages = key;
          if (installed && !asked) {
            // The lock file is there now.
            const settled = await this.leftInCheckout(run, attempt);
            return Array.isArray(settled) ? this.candidate(run, story, rights, contract.checks, attempt, settled, [lockFile]) : settled;
          }
          install = { installed, log };
          resume = attempt;
        }
        return { kind: 'refused', reason: 'Packages were asked for ' + maxInstalls + ' times and the change never came. Finish it with those that are installed, or without.' };
      },
      check: async (check, sha, cycle) => {
        const key = 'check' + contract.checks.findIndex((item) => item.name === check.name) + '-' + cycle;
        const packages = await packagesOf(sha);
        const result = await this.turn(run, thread, {
          key, stage: 'check:' + check.name, slot: 'check', actor: 'controller', label: 'The ' + check.name + ' check', role: 'verifier',
          roleVersion: 'contract@' + project.policySha.slice(0, 12), schema: 'check@1', accepted: ['passed', 'failed'],
          open: (attemptId) => {
            this.ctx.work.stageVerification(run.runId, sha);
            return {
              events: [{ type: 'step.started', data: { role: 'verifier', check: check.name, inputs: [{ type: cycle ? 'candidate' : 'base', ref: sha }] } }],
              request: { op: 'checkStart', runId: run.runId, attemptId, sha, command: commandOf(check), ...(check.report ? { report: true } : {}), ...(packages ? { packages } : {}) },
            };
          },
          close: (closed) => closed.outcome === 'check' && closed.sha === sha
            ? { outcome: closed.passed ? 'passed' : 'failed', content: { name: check.name, command: commandOf(check), ...closed }, data: { exitCode: closed.exitCode } } : { outcome: 'invalid_output' },
        });
        if (result.kind === 'blocked') throw new TurnBlocked(result.reason);
        return this.examined(run, result.attempt, check, cycle, result.content as CheckedCommit);
      },
      qa: async (sha, _criteria, cycle) => {
        const result = await this.roleTurn(project, run, thread, material, {
          name: 'qa', key: 'qa-' + cycle, packages: await packagesOf(sha), input: { ...shared, candidate: sha, changes: changed(sha), ...(contract.app ? { app: contract.app } : {}) }, inputs: [...inputs, { type: 'candidate', ref: sha, from: 'dev' }],
        });
        return result.kind === 'done' ? result.content as QaOutput : { verdict: 'not_run', notes: result.reason };
      },
      ...(contract.app ? { look: async (sha: string, cycle: number) => this.look(project, run, thread, material, { app: contract.app!, packages: await packagesOf(sha) }, sha, cycle, {
        input: { ...shared, candidate: sha, changes: changed(sha) }, inputs: [...inputs, { type: 'candidate', ref: sha, from: 'dev' }],
      }) } : {}),
      proportionality: async (sha, cycle) => {
        const result = await this.roleTurn(project, run, thread, material, {
          name: 'proportionality', key: 'proportionality-' + cycle, inputs: [...inputs, { type: 'candidate', ref: sha, from: 'dev' }],
          input: { ...shared, candidate: sha, changes: changed(sha), rules: reviewRules(story, changed(sha)) },
        });
        return result.kind === 'done' ? result.content as ProportionalityOutput
          : { verdict: 'needs_human', criterion: '', alternative: '', reason: 'The review did not run. ' + result.reason };
      },
    };
  }

  /** Installs the packages of a commit as its lock file says or, without one, those the dev role left in its manifest. */
  private async install(run: Run, thread: Attempt, key: string, sha?: string): Promise<Installed> {
    const result = await this.turn(run, thread, {
      key, stage: 'install', slot: 'check', actor: 'controller', label: 'The installation of the packages', role: 'installer',
      roleVersion: 'contract@' + run.specificationsRef!.slice(0, 12), schema: installSchema, accepted: ['installed', 'refused'],
      open: (attemptId) => {
        if (sha) this.ctx.work.stageVerification(run.runId, sha);
        return {
          events: [{ type: 'step.started', data: { role: 'installer', inputs: [sha ? { type: sha === run.baseSha ? 'base' : 'candidate', ref: sha } : { type: 'checkout', ref: manifestFile, from: 'dev' }] } }],
          request: { op: 'installStart', runId: run.runId, attemptId, ...(sha ? { sha } : {}), before: new Date(run.createdAt - packageAge).toISOString().slice(0, 10) },
        };
      },
      close: (closed) => closed.outcome === 'packages'
        ? { outcome: closed.installed ? 'installed' : 'refused', content: closed } : { outcome: 'message' in closed ? closed.outcome : 'invalid_output' },
    });
    if (result.kind === 'blocked') throw new TurnBlocked(result.reason);
    return result.content as Installed;
  }

  /** The last packages installed for a run: those its checkout works with. */
  private lastInstall(run: Run): Installed | undefined {
    return this.ctx.state.listArtifacts(run.runId).filter(({ schema }) => schema === installSchema).map(({ content }) => content as Installed).findLast(({ installed }) => installed);
  }

  /** An agent writes what to do in the application of a candidate, a browser does it, and the agent judges what came out. */
  private async look(project: Project, run: Run, thread: Attempt, material: ReadMaterial, { app, packages }: { app: App; packages?: string }, sha: string, cycle: number,
    call: Pick<RoleCall, 'input' | 'inputs'>): Promise<Omit<LookVerdict, 'sha'>> {
    let unclear: { visits: PlayReport['visits']; why: string } | undefined;
    for (let round = 1; round <= maxLooks; round++) {
      const key = cycle + '-' + round;
      const input = { ...call.input, app };
      const asked = await this.roleTurn(project, run, thread, material, {
        ...call, name: 'visit', key: 'visit-' + key, input: { ...input, ...(unclear ? { unclear } : {}) },
      });
      if (asked.kind === 'blocked') return { verdict: 'not_run', notes: asked.reason };
      const { visits } = asked.content as VisitOutput;
      const played = await this.play(run, thread, 'play-' + key, { sha, app, visits, ...(packages ? { packages } : {}) });
      if (played.kind === 'blocked') return { verdict: 'not_run', notes: played.reason };
      const { report } = played.content as { report: PlayReport };
      const judged = await this.roleTurn(project, run, thread, material, {
        ...call, name: 'look', key: 'look-' + key, input: { ...input, report }, inputs: [...call.inputs, { type: 'play', ref: played.attempt.attemptId, from: 'browser' }], pictures: played.attempt.attemptId,
      });
      if (judged.kind === 'blocked') return { verdict: 'not_run', notes: judged.reason };
      const { verdict, notes } = judged.content as LookOutput;
      if (verdict !== 'unclear') return { verdict, notes, visits: visits.filter((_, index) => report.visits[index]?.steps.every(({ ok }) => ok)) };
      unclear = { visits: report.visits, why: notes };
    }
    return { verdict: 'not_run', notes: 'The visits did not show what the story asks, ' + maxLooks + ' times. ' + (unclear?.why ?? '') };
  }

  private play(run: Run, thread: Attempt, key: string, asked: { sha: string; app: App; visits: Visit[]; packages?: string }): Promise<TurnResult> {
    const { sha } = asked;
    return this.turn(run, thread, {
      key, stage: 'play', slot: 'check', actor: 'controller', label: 'The browser', role: 'browser', roleVersion: 'contract@' + run.specificationsRef!.slice(0, 12),
      schema: 'play@1', accepted: ['played', 'not_started'],
      open: (attemptId) => {
        this.ctx.work.stageVerification(run.runId, sha);
        return {
          events: [{ type: 'step.started', data: { role: 'browser', inputs: [{ type: 'candidate', ref: sha }] } }],
          request: { op: 'playStart', runId: run.runId, attemptId, ...asked },
        };
      },
      close: (closed) => closed.outcome === 'play' && closed.sha === sha
        ? { outcome: closed.report.started ? 'played' : 'not_started', content: closed } : { outcome: 'message' in closed ? closed.outcome : 'invalid_output' },
    });
  }

  /** The dev turn whose session a new one continues: the previous cycle, or the last one of an earlier thread. */
  private lastDevTurn(run: Run, thread: Attempt, cycle: number): Attempt | undefined {
    const current = thread.attemptId + '-dev-' + cycle + '-';
    return this.ctx.state.listAttempts(run.runId)
      .filter((item) => item.stage === 'dev' && item.sessionId && !item.attemptId.startsWith(current) && ['candidate', 'install', 'needs_input'].includes(item.outcome ?? '')).at(-1);
  }

  /** The verdict on what a dev turn left, once per turn. */
  private boundary(run: Run, { attemptId }: Attempt, decision: Pick<GateDecision, 'verdict' | 'reason'> & Partial<GateDecision>, data: Record<string, unknown> = {}): void {
    this.ctx.gate({ gate: 'publication', rule: 'write-paths', ...decision }, run, { stepId: 'dev', attemptId, sourceKey: 'boundary:' + attemptId, data });
  }

  /** What the dev role changed in its checkout, or why the worker does not hand it over. */
  private async leftInCheckout(run: Run, attempt: Attempt): Promise<ChangedFile[] | Extract<DevResult, { kind: 'refused' }>> {
    const exported = await this.ctx.worker({ op: 'candidate', runId: run.runId, attemptId: attempt.attemptId });
    if (exported.ok && 'files' in exported) return exported.files;
    const reason = 'The worker refused to export the change: ' + ('error' in exported ? plainText(exported.error, 300) : 'unexpected response') + '.';
    this.boundary(run, attempt, { verdict: 'refused', reason });
    return { kind: 'refused', reason };
  }

  /** Commits what the dev turn left in its checkout, if it stays inside the write paths of the story. `own`: files Neon wrote there. */
  private candidate(run: Run, story: LotStory, rights: Rights, checks: Check[], attempt: Attempt, files: ChangedFile[], own: string[] = []): DevResult {
    const boundary = (decision: Pick<GateDecision, 'verdict' | 'reason'> & Partial<GateDecision>, data?: Record<string, unknown>) => this.boundary(run, attempt, decision, data);
    let sha: string;
    try {
      sha = this.ctx.work.create(run.runId, run.baseSha!, files, storyPolicy(rights, own), {
        // GitHub offers this text for a squash merge by hand: the issue then closes at the promotion, as when Neon merges.
        message: story.key + ': ' + story.title + '\n\nLot: ' + run.story!.lot + '@v' + run.story!.version + '\nRun: ' + run.runId + '\n\nCloses #' + story.issue, at: attempt.endedAt!,
      });
    } catch (error) {
      if (!(error instanceof CandidateRejected)) throw error;
      boundary({ verdict: 'refused', reason: plainText(error.message, 300) });
      return { kind: 'refused', reason: error.message };
    }
    const changes = this.ctx.work.stats(run.runId, run.baseSha!, sha);
    const versions = (path: string): [string | undefined, string | undefined] => [this.ctx.work.read(run.runId, run.baseSha!, path), this.ctx.work.read(run.runId, sha, path)];
    const aliases = newAliases(...versions(manifestFile));
    if (aliases.length) {
      const reason = 'A package goes by its own name, not under the one of another: ' + aliases.join(', ') + '.';
      boundary({ rule: 'package-names', verdict: 'refused', reason });
      return { kind: 'refused', reason };
    }
    if (this.alone(run)) {
      const announced = this.announced(run);
      const rewritten = rewrittenTests(changes, announced);
      const silenced = silencedTests(changes, announced, versions).filter((path) => !rewritten.includes(path));
      const settings = changedSettings(changes, announced, versions, checks);
      if (rewritten.length || silenced.length || settings.length) {
        const reason = [
          rewritten.length ? 'Nobody announced a change of the existing tests in ' + rewritten.join(', ') + '. Put back the lines that were there, and write the new tests in added lines or in new files.' : '',
          silenced.length ? 'Lines added in ' + silenced.join(', ') + ' stop or skip tests, or replace the code that was tested. Write these tests without them.' : '',
          settings.length ? 'Nobody announced a change of what the checks run or read in ' + settings.join(', ') + '. Put back what was there. When the story cannot do without this change, ask for it: the answer has to name it as written here.' : '',
        ].filter(Boolean).join(' ');
        boundary({ rule: rewritten.length || silenced.length ? 'existing-tests' : 'check-settings', verdict: 'refused', reason }, { files: rewritten.length + silenced.length + settings.length });
        return { kind: 'refused', reason };
      }
    }
    const rules = reviewRules(story, changes);
    boundary({ verdict: 'allowed', reason: 'Every changed path is one the story may write.' }, { candidateSha: sha, files: files.length, ...(rules.length ? { review: rules } : {}) });
    return { kind: 'candidate', sha, review: rules.length > 0 };
  }

  /**
   * What the story says it changes, with the answers given while its lot was prepared and in its own runs: those given to another
   * story allow nothing here. A file cited as a reference is only read.
   */
  private announced(run: Run): string {
    const answers = this.answered([...this.chain(this.requireRun(this.target(run).lot.runId)), ...this.storyRuns(run)]);
    return [run.brief.title, run.brief.body.replace(/^References: .*$/gm, ''), ...answers.map(({ answer }) => answer), ...this.changes(run)].join('\n');
  }

  /** What a story changes, and the packages it adds or brings to another version. */
  private difference(runId: string, from: string, to: string): Pick<StoryReport, 'changed' | 'packages'> {
    const { work } = this.ctx;
    const before = directPackages(work.read(runId, from, lockFile));
    const packages = directPackages(work.read(runId, to, lockFile)).filter((item) => !before.includes(item));
    return { changed: work.stats(runId, from, to), ...(packages.length ? { packages } : {}) };
  }

  /** Records the graph outcome once: publication, question or block. */
  private record(runId: string, thread: Attempt, outcome: StoryOutcome, calibration = 0): void {
    const { state } = this.ctx;
    const at = this.ctx.now();
    const before = this.requireRun(runId);
    const rechecked = outcome.kind === 'candidate' && before.candidateSha === outcome.sha && before.verifiedSha !== undefined;
    const report: StoryReport | undefined = outcome.kind !== 'candidate' ? undefined
      : { rechecked, calibration, ...this.difference(runId, rechecked ? before.checkedAgainst! : before.baseSha!, outcome.sha) };
    state.tx(() => {
      const run = this.requireRun(runId);
      if (!this.endThread(run, thread, outcome.kind, { cycles: outcome.cycles })) return;
      state.addArtifact({ runId, stepId: 'story', attemptId: thread.attemptId, role: 'controller', roleVersion: run.promptVersion ?? 'unknown', schema: outcomeSchema, createdAt: at, content: report ? { ...outcome, report } : outcome });
      const { story } = this.target(run);
      if (outcome.kind === 'needs_input') {
        this.ask(run, 'dev', outcome.question);
        return;
      }
      if (outcome.kind === 'blocked') {
        this.ctx.block({ ...run, ...(outcome.baseRed ? { baseRed: true } : {}) }, story.key + ' stopped. ' + plainText(outcome.reason, 500)
          + (outcome.baseRed ? ' The checks already failed on `' + integrationBranch + '` before this story.' : ''), 'story', [...this.voices(run), ...failedChecks(outcome.failed ?? [])]);
        return;
      }
      const { sha, review, look } = outcome;
      const alone = this.alone(run);
      const quality = outcome.qa.at(-1);
      const next: Run = {
        ...run, stage: 'publish', status: 'publishing', candidateSha: sha, verifiedSha: sha, feedback: undefined, updatedAt: at,
        checkedAgainst: rechecked ? run.checkedAgainst : run.baseSha, mergeVerdict: undefined,
      };
      state.saveRun(next);
      this.ctx.event('decision.recorded', next, { data: { decision: 'publish', reason: 'checks passed', sha, cycles: outcome.cycles } });
      this.ctx.effect(next, 'push-' + sha.slice(0, 12), 'push', { sha });
      const decide = (role: string, verdict: string, text: string, options: string[]) => {
        const decision = state.openDecision(next, text, options, at);
        this.ctx.event('decision.requested', next, { data: { decisionId: decision.decisionId, role, verdict, options } });
        this.ctx.effect(next, 'decision-' + decision.decisionId, 'comment', { body: decisionBody(decision, alone ? this.speaker('user') : undefined) });
        if (!alone) this.ctx.mail(next, decision.decisionId, decision.decisionId + ' needs your decision', decision.text);
      };
      if (review && review.verdict !== 'pass') decide('proportionality', review.verdict, reviewDecision(story, review), ['keep', 'simplify']);
      if (quality && quality.verdict !== 'pass') {
        decide('qa', quality.verdict, qualityDecision(story, quality, outcome.qaRework !== undefined), quality.verdict === 'not_run' ? ['keep'] : ['keep', 'fix']);
      }
      if (look && look.verdict !== 'pass') {
        decide('look', look.verdict, lookDecision(story, look, outcome.lookRework !== undefined), look.verdict === 'not_run' ? ['keep'] : ['keep', 'fix']);
      }
    });
  }

  /** The comment that announces the pull request of a verified story; called once it is open. */
  result(project: Project, run: Run): string {
    const { state } = this.ctx;
    const { story } = this.target(run);
    const outcome = state.listArtifacts(run.runId).filter((item) => item.schema === outcomeSchema).map((item) => item.content as StoryOutcome & { report?: StoryReport })
      .findLast((item) => item.kind === 'candidate' && item.sha === run.verifiedSha);
    if (outcome?.kind !== 'candidate') throw new Error('No outcome for the verified commit of run ' + run.runId);
    const pull = 'pull request #' + run.prNumber;
    const open = state.listDecisions(run.runId).filter(({ option }) => option === undefined).map(({ decisionId }) => decisionId);
    const calibration = this.calibration(run, outcome.report?.calibration ?? 0);
    const alone = this.alone(run);
    const change = 'comment `/neon change <text>` on it to have something changed first';
    const next = open.length ? (alone ? 'nothing to do. ' + this.speaker('user') + ' answers ' + open.join(', ') + ' above in a few minutes, or leaves it to you.'
      : 'answer ' + open.join(', ') + ' above.') + ' Nothing is merged before that.'
      : calibration ? 'your turn. Read ' + pull + ', then merge it with "Squash and merge", or ' + change + '. You merge '
        + (calibration.merged < calibration.limit ? 'the first ' + calibration.limit + ' stories yourself; this is number ' + (calibration.merged + 1) + '.' : 'every story while calibration is on.')
      : 'nothing to do. Neon merges ' + pull + ' in about a minute, once nothing is pending. Before that, ' + change + '; after that, ask in a new issue.';
    return resultBody({ run, story, url: repoUrl(project), outcome, report: outcome.report, changes: this.changes(run), voices: this.voices(run), next, alone });
  }

  // From the open pull request to the proven merge.

  /**
   * Follows each open pull request of a story: merge it when every gate allows it, prove the merge, journal it.
   * `justSent`: runs with a comment that went out during this pass.
   */
  async advance(project: Project, justSent: ReadonlySet<string>): Promise<void> {
    for (const run of this.ctx.state.listRuns(['pr_open'])) {
      if (run.repoId !== project.id || run.profile !== storyProfile) continue;
      await this.ctx.contained('advance ' + run.runId, () => this.advanceRun(project, run, justSent.has(run.runId)),
        (reason) => this.ctx.state.tx(() => this.ctx.blockRefused(run, reason, 'github-refused')));
    }
  }

  private block(run: Run, rule: string, reason: string): void {
    this.ctx.state.tx(() => this.ctx.block(run, reason, rule));
  }

  private async advanceRun(project: Project, run: Run, justSent: boolean): Promise<void> {
    const { gh, state, work } = this.ctx;
    const pull = await gh.pull(project, run.prNumber!);
    const name = 'Pull request #' + pull.number;
    if (pull.merged) return this.merged(project, run, pull);
    if (pull.state !== 'open') return this.block(run, 'pr-closed', name + ' was closed without a merge. Reopen it, then reply `/neon resume`.');
    if (pull.headSha !== run.verifiedSha) {
      return this.block(run, 'pr-head', name + ' holds commits Neon did not verify. Merge it yourself, or remove them, then reply `/neon resume`.');
    }
    const pendingDecisions = state.listDecisions(run.runId).filter((item) => item.option === undefined).map((item) => item.decisionId);
    // Two reviews may ask at once: the story goes back with both answers, not after the first one.
    if (run.rework && !pendingDecisions.length) {
      state.tx(() => {
        state.saveRun({ ...run, stage: 'story', status: 'queued', feedback: run.rework, rework: undefined, candidateSha: undefined, verifiedSha: undefined, updatedAt: this.ctx.now() });
        this.ctx.event('decision.recorded', run, { data: { decision: 'rework', reason: 'asked in an answer or a change request' } });
      });
      return;
    }
    const head = await gh.branchSha(project, integrationBranch);
    if (!head) return this.block(run, 'integration-missing', 'The branch ' + integrationBranch + ' is gone.');
    if (head !== run.checkedAgainst) return this.update(project, run, head);
    const { lot, story } = this.target(run);
    const issues = await Promise.all([...new Set([lot.steeringIssue, story.issue!])].map((number) => gh.issue(project, number)));
    const { contract } = await work.prepareRead(project, run.runId, run.baseSha!);
    const decision = mergeGate({
      verifiedSha: run.verifiedSha, headSha: pull.headSha, checkedAgainst: run.checkedAgainst, integrationHead: head,
      issuesOpen: issues.every((issue) => issue.state === 'open'), humanItems: issues.reduce((total, issue) => total + openHumanItems(issue.body), 0),
      pendingDecisions,
      calibration: this.calibration(run, contract.calibration),
    });
    const mergeVerdict = decision.rule + ':' + decision.verdict;
    const allowed = decision.verdict === 'allowed';
    // The comments say the maintainer may still ask for a change: a whole pass, with its poll, goes by before the merge.
    if (allowed && (justSent || state.runsWithUnsentComments().has(run.runId))) return;
    const judged: Run = { ...run, mergeVerdict, ...(allowed ? { stage: 'merge' } : {}) };
    if (mergeVerdict !== run.mergeVerdict) {
      state.tx(() => {
        state.saveRun(judged);
        this.ctx.gate(decision, judged, { stepId: 'merge', data: { pr: pull.number, sha: pull.headSha } });
        if (decision.rule === 'calibration') {
          const changes = this.changes(run).length;
          this.ctx.mail(judged, 'ready-' + pull.number + (changes ? '-' + changes : ''), story.key + ' is ready to merge', story.key + ' · ' + story.title + '\nPull request #' + pull.number + ' into ' + integrationBranch + '.');
        }
        if (decision.rule === 'human-item') {
          this.ctx.mail(judged, 'human-' + pull.number, story.key + ' waits for you', 'Neon merges pull request #' + pull.number + ' once the 👤 items of ' + story.key + ' and of the steering issue are ticked.');
        }
      });
    }
    if (allowed) await this.merge(project, judged, lot, story);
  }

  /** Set while the maintainer merges: on request, or until enough stories of a supervised project went through. */
  private calibration(run: Run, limit: number): { merged: number; limit: number } | undefined {
    const setting = this.ctx.state.calibration(run.repoId);
    const merged = this.ctx.state.listRuns(['closed']).filter((item) => item.repoId === run.repoId && item.journalSha).length;
    return setting === 'on' || (setting === undefined && merged < limit && !this.alone(run)) ? { merged, limit } : undefined;
  }

  /** The integration branch moved: the change is merged with it, and the checks run again on the result. */
  private async update(project: Project, run: Run, head: string): Promise<void> {
    const candidateSha = await this.ctx.work.update(project, run.runId, run.verifiedSha!, head, {
      message: 'Merge ' + integrationBranch + ' into ' + run.branch, at: this.ctx.now(),
    });
    if (!candidateSha) return this.block(run, 'merge-conflict', 'The change conflicts with ' + integrationBranch + '.'
      + (this.alone(run) ? '' : ' Reply `/neon resume` to write it again on the new base.'));
    this.ctx.state.tx(() => {
      this.ctx.state.saveRun({ ...run, stage: 'story', status: 'queued', candidateSha, checkedAgainst: head, updatedAt: this.ctx.now() });
      this.ctx.event('decision.recorded', run, { data: { decision: 'recheck', reason: 'the integration branch moved', from: run.checkedAgainst, to: head, candidateSha } });
    });
  }

  private async merge(project: Project, run: Run, lot: Lot, story: LotStory): Promise<void> {
    try {
      await this.ctx.gh.mergePull(project, storyMerge(run, lot, story));
    } catch (error) {
      if (!(error instanceof GitHubTransportError) || (error.status !== 405 && error.status !== 409)) throw error;
      const refusals = (run.mergeRefusals ?? 0) + 1;
      const refused = { ...run, mergeRefusals: refusals };
      if (refusals >= maxMergeRefusals) this.block(refused, 'merge-refused', 'GitHub refused to merge pull request #' + run.prNumber + ' ' + refusals + ' times.');
      else this.ctx.state.saveRun(refused);
      return;
    }
    const pull = await this.ctx.gh.pull(project, run.prNumber!);
    if (pull.merged) await this.merged(project, run, pull);
  }

  /** The proof that unlocks the next story: the merge commit is on the integration branch, then the journal entry. */
  private async merged(project: Project, run: Run, pull: PullState): Promise<void> {
    const { gh, state, work } = this.ctx;
    const { lot, story } = this.target(run);
    const head = await gh.branchSha(project, integrationBranch);
    if (!head || !pull.mergeSha || !await work.contains(project, run.runId, head, pull.mergeSha)) {
      return this.block(run, 'merge-proof', 'Pull request #' + pull.number + ' is merged, but its commit is not on ' + integrationBranch + '.');
    }
    let proven = run;
    if (run.mergeSha !== pull.mergeSha) {
      const { publishedSha, verifiedSha } = run;
      proven = { ...run, stage: 'journal', mergeSha: pull.mergeSha, mergedBy: run.stage === 'merge' ? 'neon' : 'maintainer', updatedAt: this.ctx.now() };
      // Merged while the story was sent back, or while its newer version was in the works.
      if (run.rework) proven = { ...proven, mergedEarly: true };
      if (publishedSha && verifiedSha !== publishedSha && (!verifiedSha || pull.headSha === publishedSha)) {
        // Nothing is lost if the newer version only added the integration head.
        const mergedEarly = !verifiedSha || !await work.contains(project, run.runId, verifiedSha, publishedSha);
        proven = { ...proven, verifiedSha: publishedSha, ...(mergedEarly ? { mergedEarly } : {}) };
      }
      state.tx(() => {
        state.saveRun(proven);
        this.ctx.gate({ gate: 'merge', rule: 'merge-proof', verdict: 'allowed', reason: 'The merge commit is on ' + integrationBranch + '.', target: 'branch:' + integrationBranch }, proven,
          { data: { pr: pull.number, mergeSha: pull.mergeSha, by: proven.mergedBy } });
      });
    }
    const path = journalPath(proven);
    const journalSha = await work.recordJournal(project, run.runId, head, {
      path, content: this.journal(proven, lot, story), message: 'journal: ' + story.key + ' of ' + lotLabel(lot), at: proven.updatedAt,
    });
    // The next story may skip its baseline when nothing but journal entries separates this head from the checked commit.
    const integrationProven = !proven.mergedEarly && work.stats(run.runId, proven.verifiedSha!, journalSha).every((change) => change.path.startsWith(journalDir));
    state.tx(() => {
      const closed: Run = { ...proven, status: 'closed', journalSha, integrationProven, updatedAt: this.ctx.now() };
      state.saveRun(closed);
      this.ctx.event('run.finished', closed, { data: { status: 'closed', reason: 'merged', pr: pull.number, mergeSha: pull.mergeSha, journalSha, integrationProven } });
      if (closed.mergedEarly) this.ctx.effect(closed, 'merged-early', 'comment', { body: mergedEarlyBody(closed) });
      this.finishLot(project, closed, lot, journalSha);
    });
  }

  /** Ends the lot after its last story; `head` is the integration commit that holds it. Called in a transaction. */
  private finishLot(project: Project, run: Run, lot: Lot, head: string): void {
    const merged = this.mergedKeys(lot);
    if (lot.stories.every((item) => merged.has(item.key))) this.endLot(project, run, lot, head);
  }

  private endLot(project: Project, run: Run, lot: Lot, head: string): void {
    const deliveries = this.deliveries(lot);
    this.ctx.state.saveLot({ ...lot, status: 'done' });
    if (isAutonomous(project)) {
      // `effectDone` promotes the lot named here once the comment is on GitHub.
      this.ctx.effect(run, 'lot-done', 'comment', { body: lotDoneBody(lot, deliveries, repoUrl(project), project.baseRef, head, true), lot: lot.lot, version: lot.version });
      return;
    }
    this.ctx.effect(run, 'lot-done', 'comment', { body: lotDoneBody(lot, deliveries, repoUrl(project), project.baseRef, head) });
    this.ctx.mail(run, 'lot-done', lotLabel(lot) + ' is done' + checksLeft(deliveries), lotDoneMail(lot, deliveries, project.baseRef));
  }

  private journal(run: Run, lot: Lot, story: LotStory): string {
    const { state } = this.ctx;
    const chain = [...this.chain(this.requireRun(lot.runId)), ...this.chain(run)];
    return journalEntry({
      run, lot, story, candidates: this.candidates(run),
      questions: this.requestRuns(run).flatMap(({ runId }) => state.listQuestions(runId)), decisions: chain.flatMap(({ runId }) => state.listDecisions(runId)),
      changes: this.changes(run), alone: this.alone(run),
      hypotheses: chain.flatMap(({ runId }) => state.listEvents({ runId })).filter((event) => event.type === 'hypothesis.recorded'),
    });
  }
}
