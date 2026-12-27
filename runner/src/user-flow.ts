// The `user` role stands in for the maintainer of an autonomous project: it answers the questions, settles the
// decisions, and reduces or drops the stories that stay blocked. It takes one matter at a time, in a thread of its own
// beside the run, which keeps its status meanwhile. Anything critical goes to the maintainer, whose own command always
// comes first: an answer found late is not sent.
import type { ReadMaterial } from './candidate.js';
import { isAutonomous, type Project } from './config.js';
import { GraphFlow, plainText, type FlowContext, type ProviderHeld, type TurnResult } from './graph-flow.js';
import { GitHubTransportError } from './github.js';
import { block, line } from './lot.js';
import type { criticality, UserOutput } from './outputs.js';
import type { PrepareFlow } from './prepare-flow.js';
import { hasFindings, type Findings } from './research.js';
import type { Attempt, Effect, Run } from './state.js';
import { decisionOptions, lotLabel, repoUrl } from './story.js';
import type { StoryFlow } from './story-flow.js';

/** Times a story goes back to dev by an answer of this role; after that its change is kept or left to the maintainer. */
const maxSendBacks = 2;

const criticalReasons: Record<Exclude<(typeof criticality)[number], 'none'>, string> = {
  safety: 'it touches the safety of people or of a structure', spending: 'it spends real money', 'private-data': 'it involves private data',
  legal: 'it involves a legal duty', irreversible: 'it cannot be undone', scope: 'it goes beyond the request',
};

/** Something the run waits for. `key` is `Q<n>`, `D<n>`, or the comment that announced a block. */
export interface Matter {
  key: string;
  kind: 'question' | 'decision' | 'block';
  text: string;
  /** What may be answered, with its effect; empty for a question, answered in free text. */
  options: { option: string; effect: string }[];
}

export const blockOptions: Matter['options'] = [
  { option: 'reduce', effect: 'Neon writes the story again without what `guidance` leaves out.' },
  { option: 'drop', effect: 'The story leaves the lot, its issue is closed, and the other stories go on.' },
];

/** What the role is given beside its matter. The cases of `evals/user.yaml` hold the same facts. */
export interface UserFacts {
  request: { title: string; body: string };
  issue: { number: number; title: string; body: string };
  story?: { key: string; title: string; criteria: string[] };
  lot?: { name: string; stories: { key: string; title: string; deps: string[] }[] };
  /** Checks that stopped the story, with the end of their logs. */
  failed?: { name: string; log: string }[];
  answers: { questionId: string; question: string; answer: string }[];
  specification: { spec: string[]; code: string[] };
  /** What was looked up on the web for the request. */
  lookedUp?: Findings;
}

export function userBrief({ key, kind, text, options }: Matter, { request, ...facts }: UserFacts): Record<string, unknown> {
  return { request, matter: { id: key, kind, text, options }, ...facts };
}

/** Why an answer cannot be used as it is; the role is asked again. */
export function unusableAnswer(matter: Matter, output: UserOutput): string | undefined {
  if (output.critical !== 'none' || !matter.options.length) return undefined;
  const option = output.answer.toLowerCase();
  if (!matter.options.some((item) => item.option === option)) return 'The answer must be one of: ' + matter.options.map((item) => item.option).join(', ') + '.';
  return option === 'reduce' && !output.guidance ? 'The guidance must say what to leave out.' : undefined;
}

/** How the maintainer takes this way out: the comment to post, ready to copy. */
function howTo(matter: Matter, answer: string, guidance: string, issue: number): string[] {
  const text = line(answer, 2000);
  const option = text.toLowerCase();
  const known = matter.options.some((item) => item.option === option);
  const comment = (body: string) => ['```', body, '```'];
  if (matter.kind === 'question') return ['To choose it, comment:', ...comment('/neon answer ' + matter.key + ' ' + text)];
  if (matter.kind === 'decision') return ['To choose it, comment:', ...comment(known ? '/neon answer ' + matter.key + ' ' + option : '/neon change ' + text)];
  if (option === 'drop') return ['To choose it, close #' + issue + '.'];
  return ['To choose it, comment this, then `/neon resume` in a second comment:', ...comment('/neon change ' + (known ? line(guidance, 2000) : text))];
}

export interface LeftFacts {
  /** How the comment names the role. */
  speaker: string;
  matter: Matter;
  /** Absent when the role gave no usable answer; `failure` says why. */
  output?: UserOutput;
  failure?: string;
  /** The issue of the story, or the steering issue. */
  issue: number;
  story?: { key: string; title: string; lot: string; others: number };
  pull?: { number: number; url: string };
}

/** The comment that leaves a matter to the maintainer, with all it takes to decide without opening the code. */
export function leftBody({ speaker, matter, output, failure, issue, story, pull }: LeftFacts): string {
  const { dossier } = output ?? {};
  const critical = output && output.critical !== 'none' ? 'It is critical: ' + criticalReasons[output.critical] + '. ' + line(output.reason, 1000) : failure ?? '';
  const waits = !story ? 'Nothing is built before your answer.'
    : story.key + { question: ' waits for your answer', decision: ' is not merged', block: ' stays stopped' }[matter.kind] + (story.others ? ', and the stories of ' + story.lot + ' that come after it wait too.' : '.');
  const own = matter.kind === 'question' ? '`/neon answer ' + matter.key + ' <answer>`'
    : matter.kind === 'decision' ? '`/neon change <text>`' : '`/neon change <text>`, then `/neon resume` in a second comment';
  return [
    speaker + ' leaves ' + (matter.kind === 'block' ? story!.key : matter.key) + ' to you. ' + critical, '',
    '### What is asked', ...(story ? ['', '**' + story.key + ' · ' + line(story.title, 200) + '** (#' + issue + ')'] : []),
    '', ...block(matter.text, 4000).split('\n').map((item) => '> ' + item),
    ...(pull ? ['', 'The change is ready to read: [pull request #' + pull.number + '](' + pull.url + '/files).'] : []),
    ...(dossier?.context ? ['', '### What to know', '', block(dossier.context, 6000)] : []),
    ...(dossier?.choices.length ? ['', '### Your choices', ...dossier.choices.flatMap(({ answer, effect, risk }, index) => [
      '', '**' + (index + 1) + '. ' + line(answer, 2000) + '**' + (index ? '' : ' (advised)'), '',
      '- **What it gives**: ' + line(effect, 2000), ...(risk ? ['- **What it costs or risks**: ' + line(risk, 2000)] : []), '',
      ...howTo(matter, answer, output!.guidance, issue),
    ])] : output ? ['', '### Your choices', '', speaker + ' would answer: ' + line(output.answer, 2000), '', ...howTo(matter, output.answer, output.guidance, issue)] : []),
    ...(dossier?.unknowns.length ? ['', '### Not known yet', '', ...dossier.unknowns.map((item) => '- ' + line(item, 1000))] : []),
    ...(dossier?.advice ? ['', '### Advice of ' + speaker, '', block(dossier.advice, 3000)] : []),
    '', '**Meanwhile**: ' + waits, '',
    '**Next**: ' + (output ? 'choose above, or say it your own way with ' + own + '.' : nextStep(matter, issue))
      + (story ? '' : ' To give the request up, close #' + issue + '.'),
  ].join('\n');
}

/** The commands that settle a matter nobody prepared. */
function nextStep(matter: Matter, issue: number): string {
  if (matter.kind === 'question') return 'comment `/neon answer ' + matter.key + ' <answer>`.';
  if (matter.kind === 'decision') return 'comment one of the answers listed under ' + matter.key + '.';
  return 'comment `/neon resume` to try again, after `/neon change <text>` to say what to do differently. To drop the story, close #' + issue + '.';
}

/** The same in a mail: what is asked, why it matters, and what the role advises. The choices are on the issue. */
export function leftMail({ matter, output, failure }: Pick<LeftFacts, 'matter' | 'output' | 'failure'>): string {
  const critical = output && output.critical !== 'none' ? 'It is critical: ' + criticalReasons[output.critical] + '. ' + output.reason : failure ?? '';
  return [
    matter.text, critical, ...(output ? ['Advised answer: ' + output.answer + (output.dossier.advice ? '\n' + output.dossier.advice : '')] : []),
    'What to know, every choice with its costs, and the comment to post for each are on the issue:',
  ].filter(Boolean).join('\n\n');
}

export class UserFlow extends GraphFlow {
  constructor(ctx: FlowContext, private readonly prepare: PrepareFlow, private readonly story: StoryFlow) {
    super(ctx, { profile: 'user', stage: 'user', letter: 'u', working: 'waiting_input', role: 'user-graph', label: 'user role' });
  }

  /** What waits for an answer, once GitHub shows it. */
  private matters(run: Run): Matter[] {
    const { state } = this.ctx;
    const posted = (key: string) => state.getEffect(run.runId, key)?.remoteId !== undefined;
    if (run.status === 'waiting_input') {
      const question = state.getQuestion(run.runId);
      return question?.publicationCommentId === undefined ? [] : [{ key: question.questionId, kind: 'question', text: question.text, options: [] }];
    }
    if (run.status === 'blocked') {
      const { recovery } = run;
      if (!run.story || recovery?.by !== 'user' || !posted(recovery.key)) return [];
      return [{ key: recovery.key, kind: 'block', text: run.feedback ?? '',
        options: blockOptions.filter(({ option }) => option !== 'reduce' || !run.recovered?.includes('reduced')) }];
    }
    if (!run.story || run.status === 'closed') return [];
    const sendBacks = this.sendBacks(run);
    return state.listDecisions(run.runId).filter((item) => item.option === undefined && posted('decision-' + item.decisionId)).map((item) => ({
      key: item.decisionId, kind: 'decision', text: item.text,
      options: item.options.filter((option) => !decisionOptions[option]?.rework || sendBacks < maxSendBacks)
        .map((option) => ({ option, effect: decisionOptions[option]!.effect })),
    }));
  }

  /** Decisions that already sent the story back, over all its runs. */
  private sendBacks(run: Run): number {
    const { state } = this.ctx;
    return state.listRunsForIssue(run.repoId, run.issueNumber).filter((item) => item.story?.key === run.story!.key && item.story.lot === run.story!.lot)
      .flatMap(({ runId }) => state.listDecisions(runId)).filter(({ option }) => option !== undefined && decisionOptions[option]?.rework).length;
  }

  private threadId(run: Run, matter: Matter): string {
    return run.runId + '-u-' + matter.key.toLowerCase();
  }

  /** Whether an answer still has something to answer. */
  awaits(run: Run, effect: Effect): boolean {
    return this.matters(run).some(({ key }) => key === effect.payload.matter);
  }

  dispatch(project: Project): void {
    if (!isAutonomous(project)) return;
    const { state } = this.ctx;
    for (const run of state.listRuns()) {
      if (run.repoId !== project.id || run.status === 'closed' || this.driving(run.runId)) continue;
      const thread = this.openThread(run.runId);
      if (thread?.nextAt !== undefined && thread.nextAt > this.ctx.now()) continue;
      if (!thread) {
        const matter = this.matters(run).find((item) => !state.getAttempt(this.threadId(run, item)));
        if (!matter) continue;
        const attemptId = this.threadId(run, matter);
        state.tx(() => {
          state.addAttempt({ attemptId, runId: run.runId, stage: 'user', startedAt: this.ctx.now() });
          this.ctx.event('step.started', run, { stepId: 'user', attemptId, data: { role: 'user-graph', graph: 'user', inputs: [{ type: matter.kind, ref: matter.key }] } });
        });
      }
      this.launch(project, run.runId);
    }
  }

  protected async drive(project: Project, run: Run, thread: Attempt): Promise<void> {
    const matter = this.matters(run).find((item) => this.threadId(run, item) === thread.attemptId);
    if (!matter) {
      this.ctx.state.tx(() => this.endThread(run, thread, 'moot'));
      return;
    }
    let material: ReadMaterial | undefined;
    try {
      material = await this.ctx.work.prepareRead(project, run.runId, run.baseSha!);
    } catch (error) {
      if (error instanceof GitHubTransportError) throw error;
    }
    const result: TurnResult = !material ? { kind: 'blocked', reason: 'Could not read the repository contract v2 and its roles at the policy commit.' }
      : await this.roleTurn(project, run, thread, material, {
        name: 'user', key: 'user', input: this.brief(run, matter, material),
        inputs: [{ type: 'issue', ref: '#' + (run.story?.issue ?? run.issueNumber) }, { type: matter.kind, ref: matter.key }, { type: 'base', ref: run.baseSha! }],
        refuse: (content) => unusableAnswer(matter, content as UserOutput),
      });
    this.record(run.runId, thread, matter, result);
  }

  private brief(run: Run, matter: Matter, { contract }: ReadMaterial): Record<string, unknown> {
    const target = run.story && this.story.target(run);
    const failed = matter.kind === 'block' ? this.story.stoppedBy(run) : [];
    const lookedUp = this.prepare.findings(run);
    return userBrief(matter, {
      request: this.prepare.instructionText(run),
      issue: { number: run.story?.issue ?? run.issueNumber, ...run.brief },
      ...(target ? {
        story: { key: target.story.key, title: target.story.title, criteria: target.story.criteria },
        lot: { name: lotLabel(target.lot), stories: target.lot.stories.map(({ key, title, deps }) => ({ key, title, deps })) },
      } : {}),
      ...(failed.length ? { failed } : {}),
      answers: run.story ? this.story.answers(run) : this.answers(run), specification: contract.refs, ...(hasFindings(lookedUp) ? { lookedUp } : {}),
    });
  }

  private option(output: UserOutput): string {
    return output.answer.toLowerCase();
  }

  /** Records the answer once: a comment that carries it out when GitHub confirms it, or the matter goes to the maintainer. */
  private record(runId: string, thread: Attempt, matter: Matter, result: TurnResult): void {
    this.ctx.state.tx(() => {
      const run = this.requireRun(runId);
      const open = this.matters(run).some(({ key }) => key === matter.key);
      const output = result.kind === 'done' ? result.content as UserOutput : undefined;
      const settled = output?.critical === 'none';
      if (!this.endThread(run, thread, !open ? 'moot' : settled ? 'answered' : 'left') || !open) return;
      if (!output || !settled) {
        this.leave(run, matter, output ? { output } : { failure: result.kind === 'blocked' ? result.reason : undefined });
        return;
      }
      const option = this.option(output);
      this.ctx.effect(run, 'verdict-' + matter.key, 'verdict', {
        matter: matter.key, kind: matter.kind, answer: matter.kind === 'question' ? plainText(output.answer, 2000) : option,
        guidance: plainText(output.guidance, 2000), reason: plainText(output.reason, 1000), body: this.verdictBody(run, matter, output),
        ...(matter.kind === 'block' && option === 'drop' ? { closes: run.story!.issue, closedAs: 'not_planned' } : {}),
      });
    });
  }

  private verdictBody(run: Run, matter: Matter, output: UserOutput): string {
    const option = this.option(output);
    const said = matter.kind === 'question' ? 'answers ' + matter.key + ': ' + block(output.answer, 2000)
      : matter.kind === 'decision' ? 'answers ' + matter.key + ' with `' + option + '`: ' + decisionOptions[option]!.effect
        : option === 'reduce' ? 'reduces ' + run.story!.key + ': ' + block(output.guidance, 2000)
          : 'drops ' + run.story!.key + ': #' + run.story!.issue + ' is closed.';
    const undo = matter.kind === 'block' && option === 'drop' ? 'To have it after all, ask for it in a new issue.'
      : run.story ? 'To have it otherwise, comment `/neon change <text>`.' : 'To have it otherwise, edit the issues of the lot once it is proposed.';
    return [this.speaker('user') + ' ' + said, '', '- **Why**: ' + line(output.reason, 1000), '', '**Next**: nothing to do. ' + undo].join('\n');
  }

  /** The maintainer decides after all. Called in a transaction. */
  private leave(run: Run, matter: Matter, found: Pick<LeftFacts, 'output' | 'failure'>): void {
    const target = run.story && this.story.target(run);
    const project = this.ctx.project(run.repoId)!;
    const body = leftBody({
      ...found, speaker: this.speaker('user'), matter, issue: run.story?.issue ?? run.issueNumber,
      ...(target ? { story: { key: target.story.key, title: target.story.title, lot: lotLabel(target.lot), others: target.lot.stories.length - 1 } } : {}),
      ...(matter.kind === 'decision' && run.prNumber ? { pull: { number: run.prNumber, url: repoUrl(project) + '/pull/' + run.prNumber } } : {}),
    });
    if (run.recovery) this.ctx.state.saveRun({ ...run, recovery: undefined });
    this.ctx.event('run.waiting', run, { stepId: 'user', data: { reason: 'maintainer', matter: matter.key } });
    this.ctx.effect(run, 'left-' + matter.key, 'comment', { body });
    const name = matter.kind === 'block' ? run.story!.key : matter.key;
    this.ctx.mail(run, 'left-' + matter.key, name + (matter.kind === 'question' ? ' needs your answer' : matter.kind === 'decision' ? ' needs your decision' : ' of ' + run.story!.lot + ' is blocked'),
      leftMail({ matter, ...found }));
  }

  // The run keeps its status: only the thread waits, and a thread that fails leaves its matter to the maintainer.

  protected override held(_run: Run, thread: Attempt, { until }: ProviderHeld): void {
    this.ctx.state.saveAttempt({ ...thread, nextAt: until });
  }

  protected override retryAt(_run: Run, thread: Attempt, nextAt: number): void {
    this.ctx.state.saveAttempt({ ...thread, nextAt });
  }

  protected override gaveUp(run: Run, thread: Attempt, reason: string): void {
    const matter = this.matters(run).find((item) => this.threadId(run, item) === thread.attemptId);
    if (matter) this.leave(run, matter, { failure: reason });
  }
}
