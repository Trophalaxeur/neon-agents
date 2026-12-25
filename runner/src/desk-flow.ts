// The front desk: each issue of one private repository is one request. Monique says which project it is about, or names a
// new one, and Josiane writes the specification a new project starts from. The rest is code: create the private
// repository, give it its first commit, know it as a project, and open the request there, where the lot flows take over.
import { randomUUID } from 'node:crypto';
import type { Files } from './candidate.js';
import { appNameOf, isAutonomous, projectSchema, repoContractV2Schema, type Project } from './config.js';
import { addedRules, handOverBody, requestDraft, specificationPath, specificationText } from './desk.js';
import { firstBranch, GitHubConflictError, GitHubRateLimitError, GitHubTransportError, type Issue, type OpenedIssue, type Repo } from './github.js';
import { GraphFlow, lotBase, plainText, type FlowContext, type RoleMaterial } from './graph-flow.js';
import { issueGate, requestGate, type GateDecision } from './guards.js';
import type { IntakeOutput, ProjectKind, SpecOutput } from './outputs.js';
import { prepareProfile, type PrepareFlow } from './prepare-flow.js';
import { projectsOf } from './projects.js';
import type { Attempt, Effect, EventInput, InboxItem, Run } from './state.js';
import { repoUrl } from './story.js';
import { kindGuide, templateFiles } from './templates.js';

export const deskProfile = 'desk';
export const deskEffects: ReadonlySet<string> = new Set(['repository', 'seed', 'request']);
const outcomeSchema = 'desk@1';
const day = 24 * 60 * 60_000;
/** Names tried for one repository: `shelf`, then `shelf-2`… */
const maxNames = 5;
/** Times Neon looks for a repository it just created before it asks for help; the last wait is of eight minutes. */
const maxLooks = 5;

type DeskOutcome =
  | { kind: 'existing'; repoId: number; reason: string }
  | { kind: 'new'; name: string; template: ProjectKind; description: string; sources: string[]; reason: string; spec: SpecOutput }
  | { kind: 'needs_input'; question: string }
  | { kind: 'blocked'; stage: string; reason: string };

/** GitHub refuses an effect for a reason only the maintainer can lift: the run stops with it. */
export class EffectRefused extends Error {}

/** `unconfirmed`: written, or not, GitHub did not say. `later`: nothing was written, the same write is due again. */
export type Sent = 'done' | 'unconfirmed' | 'later';

export interface Sending {
  allowPost: boolean;
  beforeWrite: () => void;
  /** Confirms the effect; called in the transaction that draws its consequences. */
  done: (remoteId?: number) => void;
}

function status(error: unknown): number | undefined {
  return error instanceof GitHubTransportError && !(error instanceof GitHubRateLimitError) ? error.status : undefined;
}

export class DeskFlow extends GraphFlow {
  constructor(ctx: FlowContext, private readonly prepare: PrepareFlow) {
    super(ctx, { profile: deskProfile, stage: 'desk', letter: 'd', working: 'running', role: 'desk-graph', label: 'front desk' });
  }

  is(project: Project): boolean {
    return project.id === this.ctx.cfg.frontDesk?.id;
  }

  dispatch(project: Project): void {
    this.driveRuns(project);
  }

  // Requests: an issue starts by itself, a command of the maintainer starts or resumes one.

  async open(desk: Project, issues: OpenedIssue[]): Promise<void> {
    const { state } = this.ctx;
    const { activatedAt } = state.getCursor(desk.id)!;
    for (const issue of issues) {
      if (state.findRun(desk.id, issue.number)) continue;
      const decision = requestGate(desk, activatedAt, issue);
      const origin = { repoId: desk.id, issueNumber: issue.number, actor: 'github:' + issue.authorId, sourceKey: 'issue:' + desk.id + ':' + issue.number };
      if (decision.verdict === 'allowed') this.admit(desk, issue, decision, origin);
      else this.ctx.gate(decision, undefined, { ...origin, sourceKey: origin.sourceKey + ':gate' });
    }
  }

  async command(desk: Project, item: InboxItem, save: (item: InboxItem) => void, liftedPause: boolean): Promise<void> {
    const { state, gh } = this.ctx;
    const origin = { repoId: desk.id, issueNumber: item.issueNumber, actor: 'github:' + item.authorId, sourceKey: 'comment:' + desk.id + ':' + item.commentId,
      data: { commentId: item.commentId, command: item.command } };
    const runs = state.listRunsForIssue(desk.id, item.issueNumber).filter(({ profile }) => profile === deskProfile);
    const run = runs.at(-1);
    const judge = (decision: GateDecision) => state.tx(() => {
      this.ctx.gate(decision, run?.status === 'closed' ? undefined : run, { ...origin, sourceKey: origin.sourceKey + ':gate' });
      save({ ...item, decision: decision.verdict === 'allowed' ? 'accepted' : 'ignored', runId: run?.runId, ...(decision.verdict === 'allowed' ? {} : { receipt: { reply: decision.reason } }) });
    });
    const refuse = (rule: string, reason: string) => judge({ gate: 'admission', rule, verdict: 'refused', reason });
    const accept = (issue: Issue, decision: GateDecision, previous?: Run) => this.admit(desk, issue, decision, origin, previous,
      (admitted) => save({ ...item, decision: 'accepted', runId: admitted.runId }));
    if (item.command === 'start') {
      const handedOver = runs.find((entry) => state.getEffect(entry.runId, 'request')?.status === 'done');
      if (handedOver) return refuse('handed-over', 'This request is at work already: ' + this.followedIn(handedOver) + '.');
      const active = run?.status === 'closed' ? undefined : run;
      const issue = active ? undefined : await gh.issue(desk, item.issueNumber);
      const admission = issueGate(item.issueNumber, active, issue);
      return issue && admission.verdict === 'allowed' ? accept(issue, admission, run) : judge(admission);
    }
    if (item.command !== 'resume') {
      const where = runs.map((entry) => this.followedIn(entry)).find(Boolean);
      return refuse('front-desk', 'The front desk only takes `/neon start`, `/neon answer Q<n> <text>` and `/neon resume`. The other commands go on the issue of the project' + (where ? ': ' + where : '') + '.');
    }
    if (run?.status !== 'blocked') {
      if (liftedPause) return save({ ...item, decision: 'accepted' });
      return refuse('blocked-run', 'No run is blocked on this issue; there is nothing to resume.');
    }
    const resumed = (reason: string): GateDecision => ({ gate: 'resume', rule: 'blocked-run', verdict: 'allowed', reason });
    if (run.blockedBy !== 'effect' || !run.blockedFrom) {
      const issue = await gh.issue(desk, item.issueNumber);
      state.tx(() => {
        state.saveRun({ ...run, status: 'closed', updatedAt: this.ctx.now() });
        this.ctx.event('run.finished', run, { data: { status: 'closed', reason: 'resumed' } });
        accept(issue, resumed('A new run replaces the blocked one.'), run);
      });
      return;
    }
    const { status: before, stage } = run.blockedFrom;
    state.tx(() => {
      judge(resumed('The blocked effects are sent again.'));
      for (const effect of state.listBlockedEffects(run.runId)) state.saveEffect({ ...effect, status: 'pending', attempts: 0, nextAt: this.ctx.now() });
      state.saveRun({ ...run, status: before, stage, feedback: undefined, blockedBy: undefined, blockedFrom: undefined, updatedAt: this.ctx.now() });
      this.ctx.event('run.resumed', run, { ...origin, sourceKey: origin.sourceKey + ':resumed', data: { cause: 'resume', from: stage } });
    });
  }

  private admit(desk: Project, issue: Issue, decision: GateDecision, origin: Partial<EventInput>, previous?: Run, saved?: (run: Run) => void): void {
    const { state, work } = this.ctx;
    const at = this.ctx.now();
    const runId = randomUUID();
    const brief = { title: issue.title.slice(0, 256), body: issue.body.slice(0, 12_000) };
    // The agents get a checkout like the others, with nothing of anybody's project in it.
    const baseSha = work.blank(runId, { 'README.md': 'This request has no repository yet.\n' }, { message: 'Front desk', at });
    const run: Run = {
      runId, repoId: desk.id, issueNumber: issue.number, profile: deskProfile, stage: 'desk', status: 'queued', baseRef: desk.baseRef, baseSha,
      promptVersion: 'desk-1', branch: 'none', brief, createdAt: at, updatedAt: at, ...(previous ? { resumedFrom: previous.runId, feedback: previous.feedback } : {}),
    };
    state.tx(() => {
      state.addRun(run);
      saved?.(run);
      this.ctx.gate(decision, run, { ...origin, sourceKey: origin.sourceKey + ':gate' });
      this.ctx.event('run.admitted', run, { ...origin, data: { ...origin.data, profile: run.profile, promptVersion: run.promptVersion } });
    });
    this.ctx.log('request_accepted', { runId, issue: issue.number });
  }

  /** The issue of the project that carries a request, as a link; empty before the hand-over. */
  private followedIn(run: Run): string {
    const effect = this.ctx.state.getEffect(run.runId, 'request');
    const project = effect?.remoteId === undefined ? undefined : this.ctx.project(Number(effect.payload.repoId));
    return project ? '[' + project.name + ' #' + effect!.remoteId + '](' + repoUrl(project) + '/issues/' + effect!.remoteId + ')' : '';
  }

  // The agents.

  /** Projects a request may be about: those driven by lots, with what Neon already did there. */
  private destinations() {
    const { cfg, state } = this.ctx;
    const about = new Map(state.listProjects().map(({ runId, project }) => [(project as Repo).id, this.outcome(runId)] as const));
    return projectsOf(cfg, state).filter((project) => project.publish && !project.issueNumbers.length).map((project) => {
      const outcome = about.get(project.id);
      const requests = state.listRuns().filter((run) => run.repoId === project.id && run.profile === prepareProfile && !run.instruction).map(({ brief }) => brief.title);
      return { project, seen: { name: project.name, ...(outcome?.kind === 'new' ? { description: outcome.description } : {}), requests: requests.slice(-5) } };
    });
  }

  private outcome(runId: string): DeskOutcome | undefined {
    return this.ctx.state.listArtifacts(runId).findLast(({ schema }) => schema === outcomeSchema)?.content as DeskOutcome | undefined;
  }

  protected async drive(desk: Project, run: Run, thread: Attempt): Promise<void> {
    // What the templates allow holds for a project that does not exist yet.
    const material = (sources: string[] = []): RoleMaterial => ({ contract: { models: {}, packages: 'npm', ...(sources.length ? { app: { sources } } : {}) }, projectRoles: {} });
    const answers = this.answers(run);
    const request = { number: run.issueNumber, ...run.brief };
    const shared = { request, answers, ...(run.feedback ? { previousAttemptStopped: run.feedback } : {}) };
    const inputs = [{ type: 'issue', ref: '#' + run.issueNumber }, ...answers.map(({ questionId }) => ({ type: 'answer', ref: questionId }))];
    const known = this.destinations();
    const { sources: offered } = this.ctx.cfg;
    const asked = await this.roleTurn(desk, run, thread, material(), {
      name: 'intake', key: 'intake', input: { ...shared, projects: known.map(({ seen }) => seen), kinds: kindGuide, ...(offered.length ? { outsideData: offered } : {}) }, inputs,
      refuse: (content) => {
        const { destination, project, kind, sources } = content as IntakeOutput;
        if (destination === 'existing' && !known.some(({ seen }) => seen.name === project)) return 'There is no project ' + JSON.stringify(project) + ' in the list.';
        const wrong = sources.filter((name, index) => sources.indexOf(name) !== index || !offered.some((source) => source.name === name));
        if (wrong.length) return 'There is no such outside data, or it is named twice: ' + wrong.join(', ') + '.';
        return sources.length && kind !== 'web' ? 'Outside data only reach a new project of the kind web.' : undefined;
      },
    });
    if (asked.kind === 'blocked') return this.record(desk, run.runId, thread, { kind: 'blocked', stage: 'intake', reason: asked.reason });
    const { destination, project, name, description, kind, sources, reason, question } = asked.content as IntakeOutput;
    if (destination === 'needs_input') return this.record(desk, run.runId, thread, { kind: 'needs_input', question });
    if (destination === 'existing') {
      return this.record(desk, run.runId, thread, { kind: 'existing', repoId: known.find(({ seen }) => seen.name === project)!.project.id, reason });
    }
    if (kind === 'none') throw new Error('A new project without a kind passed the output schema');
    const specified = await this.roleTurn(desk, run, thread, material(sources), {
      name: 'spec', key: 'spec', input: { ...shared, project: { name, description, kind: kindGuide[kind] } }, inputs: [...inputs, ...this.given(run.runId, 'intake')],
    });
    if (specified.kind === 'blocked') return this.record(desk, run.runId, thread, { kind: 'blocked', stage: 'spec', reason: specified.reason });
    this.record(desk, run.runId, thread, { kind: 'new', name, template: kind, description: plainText(description, 300), sources, reason, spec: specified.content as SpecOutput });
  }

  /** Records what the agents say once, with the first write it leads to. */
  private record(desk: Project, runId: string, thread: Attempt, outcome: DeskOutcome): void {
    const { state } = this.ctx;
    const at = this.ctx.now();
    state.tx(() => {
      const run = this.requireRun(runId);
      if (!this.endThread(run, thread, outcome.kind)) return;
      state.addArtifact({ runId, stepId: 'desk', attemptId: thread.attemptId, role: 'controller', roleVersion: run.promptVersion ?? 'unknown', schema: outcomeSchema, createdAt: at, content: outcome });
      if (outcome.kind === 'needs_input') return this.ask(run, 'intake', outcome.question);
      if (outcome.kind === 'blocked') return this.ctx.block(run, 'The front desk stopped at ' + outcome.stage + ': ' + plainText(outcome.reason, 500), undefined, this.voices(run));
      const sending: Run = { ...run, stage: 'hand-over', status: 'publishing', updatedAt: at };
      if (outcome.kind === 'existing') {
        state.saveRun(sending);
        this.ctx.event('decision.recorded', sending, { data: { decision: 'existing-project', reason: plainText(outcome.reason, 500), project: outcome.repoId } });
        this.ctx.effect(sending, 'request', 'request', { repoId: outcome.repoId });
        return;
      }
      const max = this.ctx.cfg.frontDesk!.projectsPer24h;
      const refusal = state.reserveBudgets([{ repoId: desk.id, kind: 'repository', key: 'request:' + runId, at, runId, window: { ms: day, max } }]);
      this.ctx.gate({ gate: 'budget', rule: 'projects-per-24h', verdict: refusal ? 'refused' : 'allowed', limit: max, reason: refusal
        ? 'Neon already created ' + refusal.inWindow + ' repositories in 24 hours, and may create ' + max + '.' : 'The repository is reserved in the 24-hour budget.' }, run);
      if (refusal) return this.ctx.block(run, 'Neon already created ' + refusal.inWindow + ' repositories in 24 hours, and may create ' + max + '. Comment `/neon resume` tomorrow.', 'budget');
      state.saveRun(sending);
      this.ctx.event('decision.recorded', sending, { data: { decision: 'new-project', reason: plainText(outcome.reason, 500), name: outcome.name, kind: outcome.template } });
      this.createRepository(sending, 1);
    });
  }

  /** The next free name of the project: two projects never share an address, whatever GitHub accepts. */
  private createRepository(run: Run, from: number): void {
    const outcome = this.newProject(run);
    const { cfg, state } = this.ctx;
    const taken = new Set([cfg.frontDesk!.name.toLowerCase(), ...projectsOf(cfg, state).map(appNameOf)]);
    for (let ordinal = from; ordinal <= maxNames; ordinal++) {
      const name = outcome.name + (ordinal > 1 ? '-' + ordinal : '');
      if (taken.has(name)) continue;
      this.ctx.effect(run, 'repository-' + ordinal, 'repository', { name, ordinal, description: outcome.description.replace(/\.$/, '') + '. Built by Neon, request ' + run.runId.slice(0, 8) + '.' });
      return;
    }
    this.ctx.block(run, 'Every name from `' + outcome.name + '` to `' + outcome.name + '-' + maxNames + '` is taken. Say in the issue how to call the project, then comment `/neon resume`.', 'name-taken');
  }

  private newProject(run: Run): Extract<DeskOutcome, { kind: 'new' }> {
    const outcome = this.outcome(run.runId);
    if (outcome?.kind !== 'new') throw new Error('No new project for run ' + run.runId);
    return outcome;
  }

  // The writes, one after the other, each found again after a lost acknowledgement.

  async send(desk: Project, run: Run, effect: Effect, sending: Sending): Promise<Sent> {
    if (effect.type === 'repository') return this.sendRepository(desk, run, effect, sending);
    try {
      return await (effect.type === 'seed' ? this.sendSeed(desk, run, effect, sending) : this.sendRequest(desk, run, effect, sending));
    } catch (error) {
      // Right after its creation, GitHub may not show the repository to the App yet.
      if (![403, 404, 422].includes(status(error) ?? 0)) throw error;
      if (effect.attempts + 1 < maxLooks) return effect.status === 'pending' ? 'later' : 'unconfirmed';
      const name = String(effect.payload.name ?? this.ctx.project(Number(effect.payload.repoId))?.name);
      throw new EffectRefused('GitHub does not let the Neon App into `' + name + '` (HTTP ' + status(error) + '). Add the repository to the installation of the App, then comment `/neon resume`.');
    }
  }

  private async sendRepository(desk: Project, run: Run, effect: Effect, { allowPost, beforeWrite, done }: Sending): Promise<Sent> {
    const { state, gh } = this.ctx;
    const [name, description] = [String(effect.payload.name), String(effect.payload.description)];
    let created: Repo | 'taken' | null;
    try {
      created = await gh.getOrCreateRepository(desk, { name, description }, allowPost, beforeWrite);
    } catch (error) {
      if (![401, 403, 422].includes(status(error) ?? 0)) throw error;
      throw new EffectRefused('GitHub does not let the Neon App create `' + name + '` (HTTP ' + status(error)
        + '). In the settings of the App, give "Repository creation" the access "Read and write", accept the change on its installation, then comment `/neon resume`.');
    }
    if (!created) return 'unconfirmed';
    const repo = created;
    state.tx(() => {
      if (repo === 'taken') {
        done();
        this.ctx.event('decision.recorded', run, { data: { decision: 'other-name', reason: 'a repository already has this name', name } });
        this.createRepository(run, Number(effect.payload.ordinal) + 1);
        return;
      }
      done(repo.id);
      this.ctx.effect(run, 'seed', 'seed', { ...repo });
    });
    return 'done';
  }

  private async sendSeed(desk: Project, run: Run, { payload }: Effect, { beforeWrite, done }: Sending): Promise<Sent> {
    const { state, gh, work } = this.ctx;
    const repo: Repo = { owner: String(payload.owner), name: String(payload.name), id: Number(payload.id) };
    const { spec, template, description, sources } = this.newProject(run);
    const marks = { name: repo.name, title: plainText(spec.title, 100), description, owner: repo.owner, year: String(new Date(run.createdAt).getUTCFullYear()) };
    const files: Files = {
      ...templateFiles(template, marks, sources),
      [specificationPath]: specificationText(spec, run.brief, { repo: desk, issue: run.issueNumber }, this.persona('spec')),
    };
    const contract = repoContractV2Schema.parse(JSON.parse(files['.neon/config.json'] ?? '{}'));
    const commit = await work.firstCommit(repo, run.runId, files, { message: 'Start ' + repo.name + ' from its specification', at: run.createdAt });
    if (!await gh.branchSha(repo, firstBranch)) {
      beforeWrite();
      await work.pushFirst(repo, run.runId, commit);
    }
    if (await gh.branchSha(repo, firstBranch) !== commit) throw new GitHubConflictError('reconcile first commit');
    const project = projectSchema.parse({
      ...repo, baseRef: firstBranch, policySha: commit, actorIds: desk.actorIds, publish: true, autonomy: 'autonomous', writePaths: contract.writePaths,
    });
    state.tx(() => {
      done();
      state.addProject(project, run.runId, this.ctx.now());
      state.settleBudget(desk.id, 'repository', 'request:' + run.runId, 'confirmed');
      this.ctx.effect(run, 'request', 'request', { repoId: repo.id });
    });
    this.ctx.log('project_created', { runId: run.runId, repoId: repo.id });
    return 'done';
  }

  private async sendRequest(desk: Project, run: Run, { payload }: Effect, { allowPost, beforeWrite, done }: Sending): Promise<Sent> {
    const { state, gh } = this.ctx;
    const project = this.ctx.project(Number(payload.repoId));
    if (!project) throw new EffectRefused('The project of this request is not connected to Neon any more.');
    const issue = await gh.getOrCreateIssue(project, requestDraft(run.runId, run.brief, { repo: desk, issue: run.issueNumber }), allowPost, beforeWrite);
    if (!issue) return 'unconfirmed';
    const base = await lotBase(gh, project);
    state.tx(() => {
      done(issue.number);
      const next: Run = { ...this.prepare.newRun(project, issue, base), requestedBy: { repoId: desk.id, issue: run.issueNumber, runId: run.runId } };
      state.addRun(next);
      this.ctx.event('run.admitted', next, { data: { profile: next.profile, baseSha: next.baseSha, contract: next.specificationsRef, requestedBy: desk.name + '#' + run.issueNumber } });
      this.ctx.effect(run, 'handed-over', 'comment', { body: this.handOver(run, project, issue.number) });
      state.saveRun({ ...run, status: 'closed', updatedAt: this.ctx.now() });
      this.ctx.event('run.finished', run, { data: { status: 'closed', reason: 'handed-over', project: project.name, issue: issue.number } });
    });
    return 'done';
  }

  private handOver(run: Run, project: Project, issue: number): string {
    const outcome = this.outcome(run.runId);
    if (outcome?.kind !== 'new' && outcome?.kind !== 'existing') throw new Error('No destination for run ' + run.runId);
    const { apps } = this.ctx.cfg;
    return handOverBody({
      intake: this.speaker('intake'), spec: this.speaker('spec'), reason: outcome.reason, project, issue, autonomous: isAutonomous(project),
      ...(outcome.kind === 'new' ? { created: {
        added: addedRules(outcome.spec), open: outcome.spec.open, sources: outcome.sources,
        ...(apps && outcome.template === 'web' ? { address: 'https://' + appNameOf(project) + '.' + apps.domain } : {}),
      } } : {}),
    });
  }
}
