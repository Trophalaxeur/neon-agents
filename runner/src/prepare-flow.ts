// Lot preparation lifecycle, homemade around the prepare graph. `/neon start` on a steering issue queues a run;
// its outcome is recorded once, in one transaction with its gates, budget reservations, lot manifest and outbox
// effects; the effects create or update the story issues, then post the preview. A lot whose issues changed since
// the preview is proposed again as its next version.
import { randomUUID } from 'node:crypto';
import type { ReadMaterial } from './candidate.js';
import { isAutonomous, mayResearch, type Project } from './config.js';
import { GraphFlow, plainText, type FlowContext, type LotBase, type RoleCall } from './graph-flow.js';
import {
  buildPrepareGraph, prepareThreadStarted, runPrepare,
  type PrepareBrief, type PrepareOutcome, type PreparePorts, type RoleResult,
} from './graphs/prepare.js';
import { GitHubTransportError, type Issue } from './github.js';
import { unattendedGate, type GateDecision } from './guards.js';
import { planLot, previewBody, singleLot, type IssueTexts } from './lot.js';
import type { ResearchOutput, TriageOutput } from './outputs.js';
import { dayOf, findingsOf, hasFindings, maxLookups, unusableFindings, unusableQuestions, type Findings } from './research.js';
import type { Attempt, Effect, Lot, LotStatus, LotStory, Run } from './state.js';

type ReadRole = 'triage' | 'research' | 'planner' | 'proportionality';

export const prepareProfile = 'prepare';
const day = 24 * 60 * 60_000;
const lotStatuses: LotStatus[] = ['proposing', 'proposed', 'approved', 'stale', 'done'];

export function storyEffectKey(story: LotStory): string | undefined {
  if (story.action === 'create') return 'issue-' + story.key;
  if (story.action === 'update') return 'issue-update-' + story.key;
  return undefined;
}

export class PrepareFlow extends GraphFlow {
  constructor(ctx: FlowContext) {
    super(ctx, { profile: prepareProfile, stage: 'prepare', letter: 'p', working: 'preparing', role: 'prepare-graph', label: 'preparation' });
  }

  /**
   * `previous` is the run this one replaces: a blocked one, or the one of a lot whose issues changed. `instruction` is
   * the request a follow-up issue belongs to.
   */
  newRun(project: Project, issue: Issue, base: LotBase, previous?: Run, instruction = previous && this.instruction(previous)): Run {
    const steering = this.steering(project, issue.number);
    if (!steering) throw new Error('Not a steering issue');
    const at = this.ctx.now();
    return {
      runId: randomUUID(), repoId: project.id, issueNumber: issue.number, profile: prepareProfile, stage: 'triage', status: 'queued',
      baseRef: base.ref, baseSha: base.sha, specificationsRef: project.policySha, promptVersion: 'prepare-1',
      branch: 'neon/lot/' + steering.lot, brief: { title: issue.title.slice(0, 256), body: issue.body.slice(0, 12_000) },
      createdAt: at, updatedAt: at, ...(instruction ? { instruction } : {}),
      ...(previous ? { resumedFrom: previous.runId, feedback: previous.feedback, recovered: previous.recovered } : {}),
    };
  }

  /** The request a run works for, named by its first preparation. */
  instruction(run: Run): string {
    return this.ctx.state.instructionOf(run);
  }

  /** The request in the maintainer's words, as Neon last read them; a follow-up issue only quotes it. */
  instructionText(run: Run): Run['brief'] {
    const id = this.instruction(run);
    const first = this.requireRun(id);
    return this.ctx.state.listRunsForIssue(run.repoId, first.issueNumber).filter((item) => item.profile === prepareProfile && this.instruction(item) === id).at(-1)!.brief;
  }

  /** What was looked up on the web for the request of a run, over all its preparations. */
  findings(run: Run): Findings {
    const id = this.instruction(run);
    return findingsOf(this.ctx.state.listRuns().filter((item) => item.repoId === run.repoId && item.profile === prepareProfile && this.instruction(item) === id)
      .sort((a, b) => a.createdAt - b.createdAt).flatMap(({ runId }) => this.ctx.state.listArtifacts(runId)).filter(({ schema }) => schema === 'research@1')
      .map(({ content, createdAt }) => ({ content: content as ResearchOutput, readOn: dayOf(createdAt) })));
  }

  /** Every version of the lots of a request, by lot name, oldest first. */
  lotsOf(repoId: number, instruction: string): Map<string, Lot[]> {
    const lots = new Map<string, Lot[]>();
    const all = lotStatuses.flatMap((status) => this.ctx.state.listLots(repoId, status)).sort((a, b) => a.createdAt - b.createdAt || a.version - b.version);
    for (const lot of all) {
      if (this.instruction(this.requireRun(lot.runId)) === instruction) lots.set(lot.lot, [...(lots.get(lot.lot) ?? []), lot]);
    }
    return lots;
  }

  /** Whether Neon approves a lot by itself; undefined in a supervised project. */
  private unattended(run: Run, lot: Lot): GateDecision | undefined {
    const project = this.ctx.project(run.repoId);
    if (!project || !isAutonomous(project)) return undefined;
    const lots = [...this.lotsOf(run.repoId, this.instruction(run)).values()];
    return unattendedGate({
      lot: lot.lot + '@v' + lot.version, humanStops: lot.stories.filter((story) => story.humanStop).map(({ key }) => key), lots: lots.length,
      stories: lots.reduce((total, versions) => total + new Set(versions.flatMap(({ stories }) => stories.map(({ key }) => key))).size, 0), budgets: project.budgets,
    });
  }

  dispatch(project: Project): void {
    this.driveRuns(project);
  }

  protected async drive(project: Project, run: Run, thread: Attempt): Promise<void> {
    let material: ReadMaterial;
    try {
      material = await this.ctx.work.prepareRead(project, run.runId, run.baseSha!);
    } catch (error) {
      if (error instanceof GitHubTransportError) throw error;
      this.record(project, run.runId, thread, { kind: 'blocked', stage: 'inputs', reason: 'Could not read the repository contract v2 and its roles at the policy commit.' });
      return;
    }
    const graph = buildPrepareGraph(this.ports(project, run, thread, material), this.ctx.checkpointer());
    const brief = await prepareThreadStarted(graph, thread.attemptId) ? undefined : await this.brief(project, run, material);
    const outcome = await runPrepare(graph, thread.attemptId, brief);
    this.record(project, run.runId, thread, outcome, await this.issueTexts(project, run, outcome), material.contract.humanStops);
  }

  /** The existing issues the lot points at, as they read now: their text is part of what gets approved. */
  private async issueTexts(project: Project, run: Run, outcome: PrepareOutcome): Promise<IssueTexts> {
    const numbers = outcome.kind === 'single' ? [run.issueNumber]
      : outcome.kind === 'plan' ? outcome.plan.stories.map((story) => story.reuse).filter((number) => number > 0) : [];
    const texts = new Map<number, Issue>();
    for (const number of numbers) texts.set(number, await this.ctx.gh.issue(project, number));
    return texts;
  }

  private async brief(project: Project, run: Run, material: ReadMaterial): Promise<PrepareBrief> {
    const steering = this.steering(project, run.issueNumber)!;
    const lookedUp = this.findings(run);
    const { stories, refs } = material.contract;
    const listed = stories.source === 'issues' ? await this.ctx.gh.listIssuesByLabel(project, stories.label) : [];
    const taken = new Set(this.ctx.state.lotsHoldingIssues(project.id).filter((lot) => lot.steeringIssue !== run.issueNumber)
      .flatMap((lot) => [lot.steeringIssue, ...lot.stories.map((story) => story.issue)]));
    const issues = listed.filter((issue) => issue.state === 'open' && !issue.isPullRequest && issue.number !== run.issueNumber && !taken.has(issue.number))
      .slice(0, 30).map((issue) => ({ number: issue.number, title: issue.title.slice(0, 200), body: issue.body.slice(0, 1500), labels: issue.labels.slice(0, 10) }));
    return {
      runId: run.runId, lot: steering.lot, steering: { number: run.issueNumber, title: run.brief.title, body: run.brief.body },
      answers: this.answers(run), stories, refs, issues, budgets: project.budgets,
      ...(run.feedback ? { stopped: run.feedback } : {}), ...(hasFindings(lookedUp) ? { lookedUp } : {}),
      ...(mayResearch(this.ctx.cfg, project) ? { lookUp: { questions: maxLookups } } : {}),
    };
  }

  /** A search that failed holds nothing up: the questions stay open, for this preparation and for the stories that follow. */
  private unanswered(run: Run, thread: Attempt, questions: string[]): void {
    const { state } = this.ctx;
    const answers = questions.map((question) => ({ question, facts: [], missing: 'The search gave no usable answer.' }));
    state.tx(() => {
      state.addArtifact({ runId: run.runId, stepId: 'research', role: 'controller', roleVersion: run.promptVersion!, schema: 'research@1', createdAt: this.ctx.now(), content: { answers } });
      this.ctx.event('decision.recorded', run, { stepId: 'research', sourceKey: 'unanswered:' + thread.attemptId, data: { decision: 'not-looked-up', reason: questions.join(' / ') } });
    });
  }

  private ports(project: Project, run: Run, thread: Attempt, material: ReadMaterial): PreparePorts {
    const call = async <T>(name: ReadRole, key: string, input: Record<string, unknown>, from: string[] = [], refuse?: RoleCall['refuse']): Promise<RoleResult<T>> => {
      const result = await this.roleTurn(project, run, thread, material, { name, key: key.replace(':', '-'), input, ...(refuse ? { refuse } : {}), inputs: [
        { type: 'steering', ref: '#' + run.issueNumber }, { type: 'base', ref: String(run.baseSha) }, { type: 'contract', ref: project.policySha },
        ...this.answers(run).map((item) => ({ type: 'answer', ref: item.questionId })),
        ...this.given(run.runId, ...from), ...(run.requestedBy ? this.given(run.requestedBy.runId, 'intake', 'spec') : []),
        ...(Array.isArray(input.issues) && input.issues.length ? [{ type: 'issues', ref: input.issues.length + ' listed' }] : []),
      ] });
      return result.kind === 'done' ? { kind: 'output', value: result.content as T } : result;
    };
    return {
      triage: (key, input) => call('triage', key, input, [], (content) => unusableQuestions((content as TriageOutput).research, mayResearch(this.ctx.cfg, project),
        [project.owner, ...this.ctx.cfg.research?.privateWords ?? []])),
      research: async (key, questions) => {
        const today = dayOf(this.ctx.now());
        const result = await this.roleTurn(project, run, thread, { contract: { models: {} }, projectRoles: {} }, {
          name: 'research', key, input: { today, questions }, inputs: this.given(run.runId, 'triage'),
          refuse: (content, searched) => unusableFindings(questions, content as ResearchOutput, searched?.pages ?? [], today),
        });
        if (result.kind !== 'done') this.unanswered(run, thread, questions);
        return this.findings(run);
      },
      planner: (key, input) => call('planner', key, input, ['triage', ...(input.lookedUp ? ['research'] : []), ...(input.feedback ? ['proportionality'] : [])]),
      proportionality: (key, input) => call('proportionality', key, input, ['planner']),
      pathExists: (path) => this.ctx.work.pathExists(run.runId, run.baseSha!, path),
    };
  }

  /** Records the graph outcome once: its gates, then the question, refusal, block or lot proposal. */
  private record(project: Project, runId: string, thread: Attempt, outcome: PrepareOutcome, texts: IssueTexts = new Map(), humanStops: string[] = []): void {
    const at = this.ctx.now();
    this.ctx.state.tx(() => {
      const run = this.requireRun(runId);
      if (!this.endThread(run, thread, outcome.kind, 'stage' in outcome ? { stage: outcome.stage } : {})) return;
      if ('gates' in outcome) for (const gate of outcome.gates) this.ctx.gate(gate, run, { stepId: 'gates' });
      const steering = this.steering(project, run.issueNumber)!;
      const identity = { repoId: run.repoId, lot: steering.lot, runId, createdAt: at, steeringIssue: run.issueNumber,
        version: (this.ctx.state.latestLot(run.repoId, steering.lot)?.version ?? 0) + 1 };
      switch (outcome.kind) {
        case 'needs_input':
          this.ask(run, outcome.stage, outcome.question);
          break;
        case 'blocked':
          this.ctx.block(run, 'The preparation stopped at ' + outcome.stage + ': ' + plainText(outcome.reason, 500), undefined, this.voices(run));
          break;
        case 'refused': {
          const refusal = outcome.gates.find((gate) => gate.verdict === 'refused')!;
          this.ctx.block(run, 'The plan was refused (' + refusal.rule + '): ' + refusal.reason + ' No issue was written.', undefined, this.voices(run));
          break;
        }
        case 'single':
          this.propose(run, singleLot(identity, outcome.triage.route as 'fix' | 'story', run.brief.title, outcome.triage.reason, outcome.triage.refs, texts, humanStops));
          break;
        case 'plan': {
          const lot = planLot(identity, outcome.plan.stories, outcome.plan.message, texts, humanStops);
          const budget = this.reserve(project, run, lot);
          this.ctx.gate(budget, run, { stepId: 'gates' });
          if (budget.verdict === 'refused') this.ctx.block(run, budget.reason + ' No issue was written.', 'budget');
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
    if (!writes) this.preview(proposing, lot);
  }

  private preview(run: Run, lot: Lot): void {
    this.ctx.effect(run, 'preview-v' + lot.version, 'preview', { body: previewBody(lot, lot.delta ? [] : this.voices(run), this.answers(run), this.unattended(run, lot)) });
  }

  /** Proposes the next version of a lot whose issues changed; the issues stay as the maintainer left them. */
  amend(run: Run, previous: Lot, lot: Lot): void {
    this.ctx.state.saveLot({ ...previous, status: 'stale' });
    this.ctx.state.addLot(lot);
    const proposing: Run = { ...run, stage: 'propose', status: 'proposing', updatedAt: this.ctx.now() };
    this.ctx.state.saveRun(proposing);
    this.ctx.event('decision.recorded', proposing, { stepId: 'propose', data: {
      decision: 'amend', lot: lot.lot, version: lot.version, hash: lot.hash, replaces: previous.version, changes: lot.delta,
    } });
    this.preview(proposing, lot);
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
      if (!pending) this.preview(run, lot);
    } else if (effect.type === 'preview') {
      this.ctx.state.saveLot({ ...current, status: 'proposed' });
      const waiting: Run = { ...run, stage: 'approval', status: 'waiting_approval', updatedAt: this.ctx.now() };
      this.ctx.state.saveRun(waiting);
      this.ctx.event('run.waiting', waiting, { stepId: 'approval', data: {
        reason: 'approval', lot: current.lot, version: current.version, hash: current.hash, comment: remoteId,
      } });
      const name = current.lot + '@v' + current.version;
      const gate = this.unattended(waiting, current);
      if (gate) this.ctx.gate(gate, waiting, { stepId: 'approval' });
      if (gate?.verdict === 'allowed') {
        this.ctx.state.putInbox({
          repoId: run.repoId, commentId: remoteId!, issueNumber: run.issueNumber, authorId: 0, by: 'controller', createdAt: this.ctx.now(),
          command: 'execute', lot: current.lot, version: current.version, runId: run.runId, decision: 'deferred_execute',
        });
        return;
      }
      this.ctx.mail(waiting, 'approval-v' + current.version, name + ' needs your approval',
        (gate ? gate.reason + '\n' : '') + current.stories.length + ' stories are proposed. Approve them with `/neon execute ' + name + '` on the issue.');
    }
  }
}
