// The report of a request, pure part: the facts the journal holds about it, what a told report must do with them, and
// the comment that ends the request at the front desk. Agents tell, code counts and checks.
import { dirname, join } from 'node:path';
import type { AppsResult } from './apps/protocol.js';
import { addedRules, specificationPath } from './desk.js';
import { block, line } from './lot.js';
import {
  reportSections, type IntakeOutput, type LookOutput, type PlannerOutput, type ProportionalityOutput, type QaOutput, type ReportOutput, type ReportSection, type ResearchOutput,
  type SpecOutput, type TriageOutput, type UserOutput,
} from './outputs.js';
import { sourceLink, type FoundFact } from './research.js';
import type { Artifact, Lot, NeonEvent, Question, Run } from './state.js';
import { repoUrl, type Deployment, type StoryReport } from './story.js';
import { findings } from './voices.js';

/** Where a fact is told; a `step` only helps the story. */
export type FactKind = 'step' | 'milestone' | 'choice' | 'failure' | 'intervention' | 'left';

const sectionOf: Record<Exclude<FactKind, 'step'>, ReportSection> = {
  milestone: 'story', choice: 'choices', failure: 'failures', intervention: 'interventions', left: 'left',
};

export interface Fact {
  /** `F1`, `F2`… in the order things happened. */
  id: string;
  at: number;
  kind: FactKind;
  /** First name of an agent, `maintainer`, or `operator` for work done on the host. */
  who: string;
  text: string;
  /** Run whose journal holds it, and the events there. */
  runId?: string;
  events: string[];
}

export interface History {
  /** The front desk run that took the request. */
  desk: Run;
  project: { owner: string; name: string };
  /** Every run of the request, oldest first: front desk, preparations, stories. */
  runs: Run[];
  /** Their events, and those of the controller meanwhile, oldest first. */
  events: NeonEvent[];
  artifacts: Artifact[];
  lots: Lot[];
  questions: Question[];
  /** What nobody in the team can check, by story. */
  manual: { story: string; items: string[] }[];
  /** What the request still needs after its last lot. */
  later?: string;
  outcome: Outcome;
  deployment?: Deployment;
  endedAt: number;
  persona: (role: string) => string;
}

/** `dropped`: its issue was closed before anything reached the base branch. */
export type Outcome = 'done' | 'dropped';

export interface Figures {
  askedAt: number;
  endedAt: number;
  /** Time during which at least one agent worked. */
  workedMs: number;
  turns: number;
  tokens: number;
  stories: number;
  /** Changes written again after a red check or a review. */
  corrections: number;
}

/** A picture of the application as an agent saw it, kept beside the state. */
export interface Picture {
  file: string;
  story: string;
  visit: string;
  about: string;
}

/** Everything the report rests on, saved with its run. */
export interface RequestRecord {
  request: Run['brief'];
  issue: number;
  project: { owner: string; name: string };
  /** The repository was created for the request. */
  created: boolean;
  outcome: Outcome;
  online?: { url: string; outcome: AppsResult['outcome'] };
  facts: Fact[];
  /** What was looked up on the web, each with its page. */
  sources: FoundFact[];
  figures: Figures;
  pictures: Picture[];
}

export function picturesDir(statePath: string): string {
  return join(dirname(statePath), 'pictures');
}

const maintainer = 'maintainer';
const operator = 'operator';

/** Attempts that led nowhere and ran again. */
const lost: ReadonlySet<string> = new Set(['retry', 'interrupted', 'invalid_output']);

const sentence = (text: unknown) => String(text).trim().replace(/[^.!?…]$/, '$&.');

export function factsOf(history: History): Fact[] {
  const { runs, artifacts, questions, persona } = history;
  const marcel = persona('controller');
  const facts: Omit<Fact, 'id'>[] = [];
  const known = new Map(runs.map((run) => [run.runId, run]));
  const contents = new Map(artifacts.flatMap((artifact) => artifact.attemptId === undefined ? [] : [[artifact.attemptId, artifact] as const]));
  const lostTurns = new Map<string, NeonEvent[]>();
  const unsure: NeonEvent[] = [];
  const written = new Set<string>();
  const planned = new Set<string>();
  const droppedByUser = new Set<string>();
  const quotas = new Set<number>();
  const subject = (run: Run | undefined): string => {
    const story = run?.story && history.lots.find(({ lot, version }) => lot === run.story!.lot && version === run.story!.version)?.stories.find(({ key }) => key === run.story!.key);
    return story ? story.key + ' (' + line(story.title, 200) + ')' : run?.profile === history.desk.profile ? 'the request' : 'the plan';
  };
  const add = (event: NeonEvent, kind: FactKind, who: string, text: string) => facts.push({
    // The whole list has to fit in one prompt, and a step only helps the story.
    at: event.at, kind, who, text: block(text, kind === 'step' ? 600 : 1500), ...(event.runId === undefined ? {} : { runId: event.runId }), events: [event.eventId],
  });

  /** One finished turn of an agent, a check or the browser. */
  const turn = (event: NeonEvent, run: Run) => {
    const outcome = String(event.data.outcome);
    if (lost.has(outcome)) {
      lostTurns.set(event.stepId ?? '', [...(lostTurns.get(event.stepId ?? '') ?? []), event]);
      return;
    }
    const artifact = event.attemptId === undefined ? undefined : contents.get(event.attemptId);
    const about = subject(run);
    switch (artifact?.schema) {
      case 'intake@1': {
        const { destination, project, reason } = artifact.content as IntakeOutput;
        if (destination !== 'needs_input') add(event, 'step', persona('intake'), 'reads the request and finds that it ' + (destination === 'new' ? 'needs a new project' : 'is about the project ' + project) + '. ' + reason);
        return;
      }
      case 'spec@1': {
        const spec = artifact.content as SpecOutput;
        add(event, 'milestone', persona('spec'), 'writes the specification "' + spec.title + '" (' + specificationPath + '). ' + spec.summary);
        const added = addedRules(spec);
        if (added.length) add(event, 'choice', persona('spec'), 'settles in the specification what the request does not say: ' + added.join(' / '));
        for (const open of spec.open) add(event, 'left', persona('spec'), 'leaves this to the maintainer, who alone can settle it: ' + open);
        return;
      }
      case 'triage@1': {
        const { route, reason } = artifact.content as TriageOutput;
        if (route !== 'needs_input') add(event, 'step', persona('triage'), 'passes the request on as ' + (route === 'fix' ? 'a correction' : route === 'story' ? 'one small change' : 'work to plan') + '. ' + reason);
        return;
      }
      case 'research@1': {
        const { answers } = artifact.content as ResearchOutput;
        const found = answers.flatMap((answer) => answer.facts.map(({ text }) => text));
        const doubts = answers.flatMap(({ facts: given, missing }) => given.length && missing ? [missing] : []);
        if (found.length) add(event, 'milestone', persona('research'), 'looks up on the web what the work depends on: ' + found.join(' / ') + (doubts.length ? ' With a doubt: ' + doubts.join(' / ') : ''));
        for (const { question, facts: given, missing } of answers) if (!given.length) add(event, 'failure', persona('research'), 'does not find on the web: ' + question + ' ' + missing);
        return;
      }
      case 'planner@1': {
        const { outcome: result, stories, justification } = artifact.content as PlannerOutput;
        if (result !== 'plan') return;
        const again = planned.has(run.runId);
        planned.add(run.runId);
        add(event, again ? 'step' : 'milestone', persona('planner'), (again ? 'writes the plan again' : 'plans the work') + ', in ' + stories.length + (stories.length > 1 ? ' steps: ' : ' step: ')
          + stories.map(({ key, title }) => key + ' ' + title).join(' / ') + '. ' + justification);
        return;
      }
      case 'proportionality@1': {
        const { verdict, reason, alternative } = artifact.content as ProportionalityOutput;
        if (verdict === 'simplify') add(event, 'choice', persona('proportionality'), 'finds ' + about + ' larger than the need and asks for less. ' + reason + (alternative ? ' Instead: ' + alternative : ''));
        else add(event, 'step', persona('proportionality'), verdict === 'pass' ? 'finds that ' + about + ' has the right size. ' + reason : 'leaves the size of ' + about + ' to be decided. ' + reason);
        return;
      }
      case 'dev@1': {
        const { outcome: result, message } = artifact.content as { outcome: string; message: string };
        if (result === 'needs_input' || result === 'install') return;
        const again = written.has(run.runId);
        written.add(run.runId);
        if (result === 'candidate') add(event, 'step', persona('dev'), (again ? 'corrects ' : 'writes ') + about + '. ' + message);
        else add(event, 'failure', persona('dev'), 'gives up on ' + about + '. ' + message);
        return;
      }
      case 'story-outcome@1': {
        const { report } = artifact.content as { report?: StoryReport };
        if (report?.packages) add(event, 'choice', persona('dev'), 'builds ' + about + ' with software made by others, from the npm registry: ' + report.packages.join(', ') + '.');
        return;
      }
      case 'check@1': {
        const { name, passed } = artifact.content as { name: string; passed: boolean };
        if (!passed) add(event, 'failure', persona('verifier'), 'the automatic check "' + name + '" fails on ' + about + '.');
        return;
      }
      case 'qa@1': {
        const { verdict, notes } = artifact.content as QaOutput;
        if (verdict === 'concerns') add(event, 'failure', persona('qa'), 'reads ' + about + ' and finds: ' + findings(notes).join(' / '));
        else add(event, 'step', persona('qa'), 'reads ' + about + ' and finds nothing against it.');
        return;
      }
      case 'look@1': {
        const { verdict, notes } = artifact.content as LookOutput;
        const looked = 'uses the application with ' + about;
        if (verdict === 'concerns') add(event, 'failure', persona('look'), looked + ' and finds: ' + findings(notes).join(' / '));
        else add(event, 'step', persona('look'), verdict === 'pass' ? looked + ', and it does what was asked.' : looked + ' but sees too little to judge, and starts again. ' + notes);
        return;
      }
      case 'play@1': {
        if (outcome === 'not_started') add(event, 'failure', persona('verifier'), 'the application does not start with ' + about + '.');
        return;
      }
      case 'user@1': {
        const { answer, guidance, reason, critical } = artifact.content as UserOutput;
        const started = history.events.find((item) => item.type === 'step.started' && item.attemptId === event.attemptId)?.data.inputs as { type: string; ref: string }[] | undefined;
        const matter = started?.find(({ type }) => ['question', 'decision', 'block'].includes(type));
        const asked = matter?.type === 'question' ? questions.find((question) => question.runId === run.runId && question.questionId === matter.ref)?.text : undefined;
        const on = asked ? 'the question "' + line(asked, 400) + '"' : 'what to do with ' + about;
        if (critical !== 'none') {
          add(event, 'step', persona('user'), 'leaves ' + on + ' to the maintainer (' + critical + '). ' + reason);
          return;
        }
        if (matter?.type === 'block' && answer.toLowerCase() === 'drop') droppedByUser.add(run.runId);
        const effect = { keep: 'keep it as it is', fix: 'have it corrected', simplify: 'take the smaller option', reduce: 'do less: ' + guidance, drop: 'give it up' }[answer.toLowerCase()];
        add(event, 'choice', persona('user'), 'settles ' + on + ': ' + sentence(matter?.type === 'question' ? answer : effect ?? answer) + ' Why: ' + reason);
        return;
      }
      default:
    }
  };

  for (const event of history.events) {
    const { data } = event;
    const run = event.runId === undefined ? undefined : known.get(event.runId);
    const byMaintainer = event.actor.startsWith('github:');
    const about = subject(run);
    switch (event.type) {
      case 'run.admitted':
        if (run === undefined) break;
        if (run.runId === runs[0]?.runId) add(event, 'milestone', maintainer, 'asks: "' + run.brief.title + '". ' + run.brief.body);
        else if (data.follows !== undefined) add(event, 'milestone', marcel, 'opens the next round of work, for what the plan had left for later: ' + (history.lots.find(({ lot, version }) => lot + '@v' + version === data.follows)?.later ?? ''));
        else if (run.resumedFrom) add(event, 'step', marcel, 'starts ' + about + ' again from the beginning.');
        break;
      case 'step.finished':
        if (run) turn(event, run);
        break;
      case 'hypothesis.recorded':
        add(event, 'choice', persona('dev'), 'chooses, for ' + about + ': ' + sentence(data.choice) + ' Why: ' + sentence(data.reason));
        break;
      case 'run.waiting':
        if (data.reason === 'question') add(event, 'step', persona(event.stepId ?? ''), 'asks: ' + String(data.question));
        else if (data.reason === 'quota' && typeof data.until === 'number' && !quotas.has(data.until)) {
          quotas.add(data.until);
          add(event, 'failure', marcel, 'has to wait: the subscription of the agents has no quota left before ' + clock(data.until) + '.');
        }
        break;
      case 'run.resumed':
        if (!byMaintainer) break;
        add(event, 'intervention', maintainer, data.cause === 'answer' ? 'answers the question ' + String(data.questionId) + ': ' + String(data.answer) : 'has ' + about + ' start again.');
        break;
      case 'approval.recorded':
        if (byMaintainer) add(event, 'intervention', maintainer, 'approves the plan.');
        break;
      case 'decision.answered':
        if (byMaintainer) add(event, 'intervention', maintainer, 'decides about ' + about + ': ' + String(data.option) + '.');
        break;
      case 'decision.recorded':
        if (data.decision === 'other-name') add(event, 'step', marcel, 'finds that the name ' + String(data.name) + ' is taken, and tries the next one.');
        else if (data.decision === 'not-looked-up') add(event, 'failure', persona('research'), 'brings no usable answer from the web to: ' + String(data.reason));
        else if (data.decision === 'change' && byMaintainer) add(event, 'intervention', maintainer, 'asks for a change of ' + about + ': ' + String(data.reason));
        else if (data.decision === 'promote' && byMaintainer) add(event, 'intervention', maintainer, 'has the finished work delivered.');
        break;
      case 'gate.decided':
        if (data.gate === 'publication' && data.verdict === 'refused') add(event, 'failure', marcel, 'refuses ' + about + ' as written. ' + String(data.reason));
        else if (data.gate === 'merge' && data.rule === 'merge-proof' && data.by === 'maintainer') add(event, 'intervention', maintainer, 'merges ' + about + ' by hand.');
        break;
      case 'run.blocked':
        add(event, 'failure', marcel, 'stops ' + about + '. ' + String(data.reason));
        break;
      case 'run.finished':
        if (data.reason === 'merged') add(event, 'milestone', marcel, 'adds ' + about + ' to the product, once everything above is in order.');
        else if (data.reason === 'issue-closed') {
          if (event.runId !== undefined && droppedByUser.has(event.runId)) add(event, 'step', marcel, 'closes ' + about + ', which is given up.');
          else add(event, 'intervention', maintainer, 'closes the issue of ' + about + ', which stops it.');
          if (data.openPull !== undefined) add(event, 'left', marcel, 'leaves the pull request #' + String(data.openPull) + ' of ' + about + ' open. Nobody in the team works on it any more: close it, or merge it by hand.');
        }
        break;
      case 'effect.confirmed':
        // Without an id, the name was taken: the attempt ended there.
        if (data.type === 'repository' && data.remoteId !== undefined) add(event, 'milestone', marcel, 'creates the private repository ' + history.project.name + '.');
        break;
      case 'effect.uncertain':
        unsure.push(event);
        break;
      case 'control.paused':
        if (event.actor === 'controller') add(event, 'failure', marcel, 'stops the whole team by himself. ' + String(data.reason));
        else add(event, 'intervention', byMaintainer ? maintainer : operator, 'pauses the whole team. ' + String(data.reason ?? ''));
        break;
      case 'control.resumed':
        add(event, 'intervention', byMaintainer ? maintainer : operator, 'lets the team go on. ' + String(data.reason ?? ''));
        break;
      case 'control.started':
        add(event, 'intervention', operator, 'the program that runs the team starts again: an installation, a restart by hand, or a recovery after a crash. The journal does not say which.');
        break;
      case 'intervention.recorded':
        add(event, 'intervention', operator, String(data.reason));
        break;
      default:
    }
  }

  const grouped = (events: NeonEvent[], text: string) => facts.push({ at: events[0]!.at, kind: 'failure', who: marcel, text, events: events.map(({ eventId }) => eventId) });
  for (const [step, events] of lostTurns) {
    grouped(events, 'has ' + persona(step.startsWith('check:') || step === 'play' || step === 'install' ? 'verifier' : step) + ' start ' + (events.length > 1 ? events.length + ' turns' : 'a turn') + ' again: the first try was cut short or gave nothing usable.');
  }
  if (unsure.length) {
    grouped(unsure, 'does not get the answer of GitHub to ' + (unsure.length > 1 ? unsure.length + ' writes' : 'one write') + ', and looks there for what was written before trying again, so that nothing is there twice.');
  }

  const last = (kind: FactKind, text: string, who = marcel) => facts.push({ at: history.endedAt, kind, who, text: block(text, 1500), events: [] });
  const { deployment, manual, later, outcome } = history;
  const merged = history.events.some(({ type, data }) => type === 'run.finished' && data.reason === 'merged');
  if (deployment?.result.outcome === 'online') last('milestone', 'puts the application online at ' + deployment.url + '.');
  else if (deployment) last('failure', 'cannot put the application online. ' + ('reason' in deployment.result ? deployment.result.reason : ''));
  for (const { story, items } of manual) for (const item of items) last('left', 'leaves this to be checked by hand, which no agent can do, for ' + story + ': ' + item, persona('qa'));
  if (later) last('left', 'did not plan this part of the request: ' + later, persona('planner'));
  last('milestone', outcome === 'done' ? 'closes the request: what was planned is delivered' + (later ? ', a part of the request is not.' : '.') : 'closes the request, which was dropped.' + (merged ? ' What was added to the product stays on the branch neon/integration, and was not delivered.' : ' Nothing of it was delivered.'));
  return facts.sort((a, b) => a.at - b.at).map((fact, index) => ({ id: 'F' + (index + 1), ...fact }));
}

/** Local time of the process (`TZ`), as somebody would say it. */
export function clock(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) + ' ' + two(date.getHours()) + ':' + two(date.getMinutes());
}

/** Why a report cannot be used: it names a fact that does not exist, or leaves one out of its place. */
export function unusableReport(facts: Fact[], report: ReportOutput): string | undefined {
  const known = new Map(facts.map((fact) => [fact.id, fact]));
  const problems: string[] = [];
  const cited = new Map(reportSections.map((name) => [name, new Set(report[name].flatMap((entry) => entry.facts))]));
  const unknown = [...new Set([...cited.values()].flatMap((ids) => [...ids]))].filter((id) => !known.has(id));
  if (unknown.length) problems.push('These facts do not exist: ' + unknown.join(', ') + '.');
  for (const [kind, name] of Object.entries(sectionOf) as [Exclude<FactKind, 'step'>, ReportSection][]) {
    const missing = facts.filter((fact) => fact.kind === kind && !cited.get(name)!.has(fact.id)).map(({ id }) => id);
    if (missing.length) problems.push('Not told in `' + name + '`: ' + missing.join(', ') + '.');
    if (name !== 'story' && report[name].length && !facts.some((fact) => fact.kind === kind)) problems.push('`' + name + '` must be empty: no fact is of that kind.');
  }
  return problems.length ? problems.join(' ') : undefined;
}

type Language = ReportOutput['language'];

/** Said instead of the story when the agent could not tell it. */
export const untold = 'Nobody could tell this request, so here is what the journal says.';

/** The artifact the page of the dashboard is made from. */
export const recordSchema = 'request-record@1';

interface Labels {
  sections: Record<Exclude<ReportSection, 'story'>, string>;
  nobody: string;
  figures: string;
  facts: string;
  sources: string;
  /** Before the day a page was read. */
  readOn: string;
  pictures: string;
  online: string;
  repository: string;
  page: string;
  figure: Record<'elapsed' | 'worked' | 'stories' | 'corrections' | 'turns' | 'tokens', string>;
}

export const labels: Record<Language, Labels> = {
  fr: {
    sections: { choices: 'Ce que l’équipe a choisi sans demander', failures: 'Ce qui a coincé, et la suite', interventions: 'Qui est intervenu', left: 'Ce qui reste à faire ou à vérifier' },
    nobody: 'Personne : l’équipe est allée seule de la demande à la fin.', figures: 'En chiffres', facts: 'Les faits du journal', sources: 'D’où viennent les informations', readOn: 'lu le', pictures: 'En images',
    online: 'Ouvrir l’application', repository: 'Le dépôt', page: 'Les captures et les faits, un par un',
    figure: { elapsed: 'De la demande à la fin', worked: 'Temps de travail des agents', stories: 'Étapes livrées', corrections: 'Corrections en cours de route', turns: 'Tours d’agents', tokens: 'Jetons utilisés' },
  },
  en: {
    sections: { choices: 'What the team chose without asking', failures: 'What went wrong, and what came of it', interventions: 'Who stepped in', left: 'What is left to do or to check' },
    nobody: 'Nobody: the team went from the request to the end on its own.', figures: 'In figures', facts: 'The facts of the journal', sources: 'Where the information comes from', readOn: 'read on', pictures: 'In pictures',
    online: 'Open the application', repository: 'The repository', page: 'The pictures and the facts, one by one',
    figure: { elapsed: 'From the request to the end', worked: 'Time the agents worked', stories: 'Steps delivered', corrections: 'Corrections on the way', turns: 'Agent turns', tokens: 'Tokens used' },
  },
};

function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  return [days ? days + ' d' : '', hours ? hours + ' h' : '', days ? '' : (minutes % 60) + ' min'].filter(Boolean).join(' ');
}

/** The figures, one per line of a list or a table. */
export function figureLines({ askedAt, endedAt, workedMs, stories, corrections, turns, tokens }: Figures, language: Language): [string, string][] {
  const { figure } = labels[language];
  const days = (text: string) => language === 'fr' ? text.replace(' d', ' j') : text;
  return [
    [figure.elapsed, days(span(endedAt - askedAt))], [figure.worked, days(span(workedMs))], [figure.stories, String(stories)],
    [figure.corrections, String(corrections)], [figure.turns, String(turns)], [figure.tokens, String(tokens).replace(/\B(?=(?:\d{3})+$)/g, ' ')],
  ];
}

export function reportPage(dashboardUrl: string, issue: number): string {
  return dashboardUrl.replace(/\/$/, '') + '/requests/' + issue + '.html';
}

/** The report as a comment. Without `told`, the facts stand in for it: the end of a request is never silent. */
export function reportBody(record: RequestRecord, told: ReportOutput | undefined, by: string, dashboardUrl?: string): string {
  const language = told?.language ?? 'en';
  const words = labels[language];
  const { online, project, issue, facts, sources, figures } = record;
  const list = (entries: { text: string }[]) => entries.map(({ text }) => '- ' + line(text, 2000));
  const links = [
    ...(online?.outcome === 'online' ? ['[' + words.online + '](' + online.url + ')'] : []),
    '[' + words.repository + '](' + repoUrl(project) + ')',
    ...(dashboardUrl ? ['[' + words.page + '](' + reportPage(dashboardUrl, issue) + ')'] : []),
  ].join(' · ');
  const story = told ? told.story.flatMap(({ text }) => [block(text, 2000), ''])
    : [untold, '', ...list(facts.filter(({ kind }) => kind !== 'step').map(({ who, text }) => ({ text: who + ': ' + text }))), ''];
  const sections = told ? (['choices', 'failures', 'interventions', 'left'] as const).flatMap((name) => {
    const entries = told[name];
    if (!entries.length && name !== 'interventions') return [];
    return ['### ' + words.sections[name], '', ...(entries.length ? list(entries) : [words.nobody]), ''];
  }) : [];
  return [
    '## ' + line(told?.title ?? record.request.title, 200), '', links, '', ...story, ...sections,
    ...(sources.length ? ['### ' + words.sources, '', ...sources.map(({ text, source, readOn }) => '- ' + line(text, 500) + ' — ' + sourceLink(source) + ', ' + words.readOn + ' ' + readOn), ''] : []),
    '### ' + words.figures, '', ...figureLines(figures, language).map(([name, value]) => '- ' + name + (language === 'fr' ? ' : ' : ': ') + value), '',
    ...(told ? ['— ' + by] : []),
  ].join('\n').trim();
}

/** The subject of the mail that carries the report: how it ended, then what is left. */
export function reportSubject(record: RequestRecord): string {
  const left = record.facts.filter(({ kind }) => kind === 'left').length;
  return line(record.request.title, 80) + (record.outcome === 'dropped' ? ' is dropped' : ' is done')
    + (record.online && record.online.outcome !== 'online' ? ', but not online' : '') + (left ? ', with ' + left + (left > 1 ? ' points' : ' point') + ' left to you' : '');
}
