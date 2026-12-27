// The end of a request made at the front desk. Once nothing of it is left to do in its project, code gathers what the
// journal says, Martine tells it, and the front desk issue closes on her report. If she cannot, the facts are posted as
// they are: whoever asked always learns how it ended.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Project } from './config.js';
import { GraphFlow, type FlowContext, type ProviderHeld } from './graph-flow.js';
import type { ReportOutput } from './outputs.js';
import type { PrepareFlow } from './prepare-flow.js';
import { clock, factsOf, picturesDir, recordSchema, reportBody, reportSubject, unusableReport, type History, type Picture, type RequestRecord } from './report.js';
import type { Attempt, NeonEvent, Run } from './state.js';
import type { StoryFlow } from './story-flow.js';
import { personas } from './trace/projection.js';
import { usageOf } from './usage.js';

export const reportProfile = 'report';
const maxPictures = 12;
/** A report is not worth a longer wait for the quota: the facts go out without a story. */
const maxHold = 6 * 60 * 60_000;

/** What an attempt with pictures leaves in the state. */
interface Played {
  report: { visits: { name: string; shots: { file: string; about: string }[] }[] };
}

export class ReportFlow extends GraphFlow {
  constructor(ctx: FlowContext, private readonly prepare: PrepareFlow, private readonly story: StoryFlow) {
    super(ctx, { profile: reportProfile, stage: 'report', letter: 'r', working: 'running', role: 'report-graph', label: 'report' });
  }

  dispatch(desk: Project): void {
    this.driveRuns(desk);
  }

  /** Opens the report of each request of a project that is over. */
  async open(project: Project): Promise<void> {
    const { cfg, state, work } = this.ctx;
    const desk = cfg.frontDesk && this.ctx.project(cfg.frontDesk.id);
    if (!desk) return;
    const reported = new Set(state.listRuns().filter(({ profile }) => profile === reportProfile).map((run) => run.requestedBy!.runId));
    for (const first of state.listRuns(['closed'])) {
      const { requestedBy } = first;
      if (first.repoId !== project.id || !requestedBy || reported.has(requestedBy.runId) || !await this.over(project, first)) continue;
      const at = this.ctx.now();
      const runId = randomUUID();
      const asked = this.requireRun(requestedBy.runId);
      const run: Run = {
        runId, repoId: desk.id, issueNumber: requestedBy.issue, profile: reportProfile, stage: 'report', status: 'queued', baseRef: desk.baseRef,
        baseSha: work.blank(runId, { 'README.md': 'The facts are in the brief.\n' }, { message: 'Report', at }),
        promptVersion: 'report-1', branch: 'none', brief: asked.brief, createdAt: at, updatedAt: at, requestedBy,
      };
      state.tx(() => {
        state.addRun(run);
        this.ctx.event('run.admitted', run, { data: { profile: run.profile, promptVersion: run.promptVersion, reports: requestedBy.runId } });
      });
    }
  }

  /** Every run of a request in its project, oldest first. */
  private runsOf(first: Run): Run[] {
    return this.ctx.state.listRuns().filter((run) => run.repoId === first.repoId && this.prepare.instruction(run) === first.runId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Nothing is at work or on its way to GitHub, and the issues of the request are closed, by Neon or by the maintainer. */
  private async over(project: Project, first: Run): Promise<boolean> {
    const { gh, state } = this.ctx;
    const runs = this.runsOf(first);
    const ids = new Set(runs.map(({ runId }) => runId));
    const issues = [...new Set(runs.map(({ issueNumber }) => issueNumber))];
    if (runs.some(({ status }) => status !== 'closed') || state.unsentEffects().some(({ runId }) => ids.has(runId))) return false;
    const promoting = ['deferred_promote', 'deferred_execute'].flatMap((decision) => state.listInbox(decision));
    if (promoting.some((item) => item.repoId === project.id && issues.includes(item.issueNumber))) return false;
    for (const number of issues) if ((await gh.issue(project, number)).state === 'open') return false;
    return true;
  }

  protected async drive(desk: Project, run: Run, thread: Attempt): Promise<void> {
    const record = this.saved(run) ?? await this.gather(run, thread);
    const facts = record.facts.map(({ id, at, kind, who, text }) => ({ id, at: clock(at), kind, who, text }));
    const told = await this.roleTurn(desk, run, thread, { contract: { models: {} }, projectRoles: {} }, {
      name: 'report', key: 'report', input: { request: record.request, facts }, inputs: [{ type: 'facts', ref: record.facts.length + ' facts' }],
      refuse: (content) => unusableReport(record.facts, content as ReportOutput),
    });
    this.ctx.state.tx(() => this.publish(run.runId, thread, record, told.kind === 'done' ? told.content as ReportOutput : undefined));
  }

  private saved(run: Run): RequestRecord | undefined {
    return this.ctx.state.listArtifacts(run.runId).find(({ schema }) => schema === recordSchema)?.content as RequestRecord | undefined;
  }

  /** The facts are fixed here, once: a restart tells the same ones, under the same names. */
  private async gather(run: Run, thread: Attempt): Promise<RequestRecord> {
    const { state } = this.ctx;
    const deskRun = this.requireRun(run.requestedBy!.runId);
    const first = state.listRuns().find((item) => item.profile !== reportProfile && item.requestedBy?.runId === deskRun.runId)!;
    const project = this.ctx.project(first.repoId)!;
    const work = this.runsOf(first);
    const runs = [...this.chain(deskRun), ...work];
    const ids = new Set(runs.map(({ runId }) => runId));
    const issues = new Set(work.flatMap(({ issueNumber, story }) => [issueNumber, story?.issue]));
    const about = ({ repoId, issueNumber }: NeonEvent) => repoId === first.repoId ? issues.has(issueNumber) : repoId === deskRun.repoId && issueNumber === deskRun.issueNumber;
    const lots = [...this.prepare.lotsOf(first.repoId, first.runId).values()].flat();
    const last = lots.toSorted((a, b) => a.createdAt - b.createdAt).at(-1);
    const askedAt = runs[0]!.createdAt;
    const deployment = work.map((item) => this.story.deployment(item)).findLast(Boolean);
    const history: History = {
      desk: deskRun, project, runs, lots, deployment, endedAt: run.createdAt,
      // Beside the events of its runs, what happened to its issues, and to the whole team while it was at work.
      events: state.listEvents().filter((event) => event.at >= askedAt && event.at <= run.createdAt && (event.runId !== undefined ? ids.has(event.runId)
        : event.issueNumber !== undefined ? about(event)
          : event.type.startsWith('control.') || (event.type === 'intervention.recorded' && (event.data.repo === undefined || event.repoId === first.repoId)))),
      artifacts: runs.flatMap(({ runId }) => state.listArtifacts(runId)), questions: runs.flatMap(({ runId }) => state.listQuestions(runId)),
      manual: this.story.leftOf(lots), ...(last?.status === 'done' && last.later ? { later: last.later } : {}),
      outcome: last?.status === 'done' ? 'done' : 'dropped',
      persona: (role) => this.ctx.roles.get(role)?.header.persona ?? personas[role] ?? 'Neon',
    };
    const pictures = await this.pictures(run, work);
    const attempts = runs.flatMap(({ runId }) => state.listAttempts(runId));
    const record: RequestRecord = {
      request: deskRun.brief, issue: deskRun.issueNumber, project: { owner: project.owner, name: project.name }, outcome: history.outcome, pictures, facts: factsOf(history),
      sources: this.prepare.findings(first).facts,
      created: state.listProjects().some(({ runId }) => ids.has(runId)),
      ...(deployment ? { online: { url: deployment.url, outcome: deployment.result.outcome } } : {}),
      figures: {
        askedAt, endedAt: run.createdAt, ...usageOf(state, ids), workedMs: covered(attempts.filter(({ provider }) => provider)),
        stories: new Set(work.flatMap(({ story, journalSha }) => story && journalSha ? [story.lot + story.key] : [])).size,
        corrections: runs.reduce((total, { runId }) => total + Math.max(0, attempts.filter((item) => item.runId === runId && item.stage === 'dev' && item.outcome === 'candidate').length - 1), 0),
      },
    };
    state.addArtifact({ runId: run.runId, stepId: 'report', attemptId: thread.attemptId, role: 'controller', roleVersion: run.promptVersion!, schema: recordSchema, createdAt: this.ctx.now(), content: record });
    return this.saved(run)!;
  }

  /** The last look at each story, copied from the worker beside the state; a picture that cannot be read is left out. */
  private async pictures(run: Run, work: Run[]): Promise<Picture[]> {
    const { state, worker } = this.ctx;
    const seen = work.filter(({ journalSha }) => journalSha).flatMap(({ runId, story }) => {
      const attempt = state.listAttempts(runId).findLast(({ stage, outcome }) => stage === 'play' && outcome === 'played');
      const played = attempt && state.listArtifacts(runId).find(({ attemptId }) => attemptId === attempt.attemptId)?.content as Played | undefined;
      return (played?.report.visits ?? []).flatMap(({ name, shots }) => shots.map((shot) => ({ runId, attemptId: attempt!.attemptId, story: story!.key, visit: name, ...shot })));
    }).slice(-maxPictures);
    const dir = join(picturesDir(this.ctx.cfg.statePath), run.runId);
    const kept: Picture[] = [];
    for (const { runId, attemptId, file: source, story, visit, about } of seen) {
      const response = await worker({ op: 'picture', runId, attemptId, file: source });
      if (!response.ok || !('picture' in response)) {
        this.ctx.log('picture_left_out', { runId, attemptId, file: source });
        continue;
      }
      const file = (kept.length + 1) + '.png';
      mkdirSync(dir, { recursive: true, mode: 0o750 });
      writeFileSync(join(dir, file), Buffer.from(response.picture, 'base64'), { mode: 0o640 });
      kept.push({ file, story, visit, about });
    }
    return kept;
  }

  /** Ends the front desk issue on the report. Called in a transaction. */
  private publish(runId: string, thread: Attempt, record: RequestRecord, told: ReportOutput | undefined): void {
    const run = this.requireRun(runId);
    if (!this.endThread(run, thread, told ? 'told' : 'facts-only')) return;
    const body = reportBody(record, told, this.speaker('report'), this.ctx.cfg.dashboardUrl);
    this.ctx.effect(run, 'report', 'comment', { body, closes: run.issueNumber, closedAs: record.outcome === 'done' ? 'completed' : 'not_planned', onClosed: true });
    this.ctx.mail(run, 'report', reportSubject(record), body);
    this.ctx.state.saveRun({ ...run, status: 'closed', updatedAt: this.ctx.now() });
    this.ctx.event('run.finished', run, { data: { status: 'closed', reason: told ? 'told' : 'facts-only' } });
  }

  protected override held(run: Run, thread: Attempt, error: ProviderHeld): void {
    if (error.until - this.ctx.now() <= maxHold) super.held(run, thread, error);
    else this.publish(run.runId, thread, this.saved(run)!, undefined);
  }

  protected override gaveUp(run: Run, thread: Attempt, reason: string): void {
    const record = this.saved(run);
    if (record) this.publish(run.runId, thread, record, undefined);
    else super.gaveUp(run, thread, reason);
  }
}

/** Time covered by attempts that may overlap. */
function covered(attempts: Attempt[]): number {
  let total = 0;
  let reached = 0;
  for (const { startedAt, endedAt = startedAt } of attempts.toSorted((a, b) => a.startedAt - b.startedAt)) {
    total += Math.max(0, endedAt - Math.max(startedAt, reached));
    reached = Math.max(reached, endedAt);
  }
  return total;
}
