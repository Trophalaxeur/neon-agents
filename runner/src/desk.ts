// Texts of the front desk, pure part: the specification a new project starts from, the issue that carries a request into
// its project, and what the desk tells the person who asked.
import { redact } from './redact.js';
import type { IssueDraft } from './github.js';
import { block, line } from './lot.js';
import type { IntakeOutput, SpecOutput } from './outputs.js';
import { repoUrl } from './story.js';

export const requestLabel = 'neon:request';
export const specificationPath = 'docs/specification.md';

export interface Request {
  title: string;
  body: string;
}

/** Where a request was written: an issue of the front desk. */
export interface RequestSource {
  repo: { owner: string; name: string };
  issue: number;
}

/** Why the front desk cannot follow the role that says where a request goes. `projects` and `sources`: the names it was given. */
export function unusableIntake({ destination, project, kind, sources }: IntakeOutput, known: { projects: string[]; sources: string[] }): string | undefined {
  if (destination === 'existing' && !known.projects.includes(project)) return 'There is no project ' + JSON.stringify(project) + ' in the list.';
  const wrong = sources.filter((name, index) => sources.indexOf(name) !== index || !known.sources.includes(name));
  if (wrong.length) return 'There is no such outside data, or it is named twice: ' + wrong.join(', ') + '.';
  return sources.length && kind !== 'web' ? 'Outside data only reach a new project of the kind web.' : undefined;
}

function sourceLink({ repo, issue }: RequestSource): string {
  return '[' + repo.name + ' #' + issue + '](' + repoUrl(repo) + '/issues/' + issue + ')';
}

function quoted({ title, body }: Request): string[] {
  return [title, ...(body.trim() ? ['', ...body.trim().split(/\r?\n/)] : [])].map((text) => ('> ' + redact(text)).trimEnd());
}

/** Rules the role settled by itself, in the order of the document. */
export function addedRules(spec: SpecOutput): string[] {
  return spec.sections.flatMap(({ rules }) => rules).filter(({ added }) => added).map(({ text }) => line(text, 600));
}

/** `docs/specification.md`: the request in its own words first, then what Josiane makes of it. */
export function specificationText(spec: SpecOutput, request: Request, source: RequestSource, persona: string): string {
  const list = (title: string, items: string[]) => items.length ? ['', '## ' + title, '', ...items.map((item) => '- ' + line(item, 1000))] : [];
  return [
    '# ' + line(spec.title, 100), '', block(spec.summary, 1500), '',
    '## The request, word for word', '', ...quoted(request), '',
    'It comes from ' + sourceLink(source) + ', and wins over everything below.', '',
    '## Rules', '', persona + ' wrote them from the request. *Added* marks what the request does not say.',
    ...spec.sections.flatMap(({ heading, rules }) => ['', '### ' + line(heading, 100), '', ...rules.map(({ text, added }) => '- ' + line(text, 600) + (added ? ' *(added)*' : ''))]),
    ...list('Examples', spec.examples), ...list('Out of scope', spec.outOfScope), ...list('For the maintainer only', spec.open), '',
  ].join('\n');
}

/** The issue that starts the work in the project: the request in its own words, for whoever plans it. */
export function requestDraft(runId: string, request: Request, source: RequestSource): IssueDraft {
  return {
    marker: '<!-- neon:request:' + runId + ' -->', title: redact(request.title).slice(0, 256), labels: [requestLabel],
    body: redact(request.body).trim() + '\n\n---\n\nAsked at the front desk: ' + sourceLink(source) + '.',
  };
}

export interface HandOver {
  /** The agents, as a comment names them. */
  intake: string;
  spec: string;
  reason: string;
  project: { owner: string; name: string };
  issue: number;
  /** Set for a project created for the request. */
  created?: { added: string[]; open: string[]; sources: string[]; address?: string };
  autonomous: boolean;
}

/** Tells where the request went, and what was settled on the way. */
export function handOverBody({ intake, spec, reason, project, issue, created, autonomous }: HandOver): string {
  const url = repoUrl(project);
  const name = '[`' + project.name + '`](' + url + ')';
  return [
    created ? 'Neon created the private repository ' + name + ' for this request.' : 'This request is about ' + name + '.',
    'The work goes on in [' + project.name + ' #' + issue + '](' + url + '/issues/' + issue + ').', '',
    '- ' + intake + ': ' + line(reason, 1000),
    ...(created ? ['- ' + spec + ' wrote [the specification](' + url + '/blob/main/' + specificationPath + ').'
      + (created.added.length ? ' The request does not say this, so it is settled there:' : ' It adds nothing to the request.'),
    ...created.added.map((rule) => '  - ' + rule)] : []),
    ...(created?.sources.length ? ['- It may read these data of yours, and never write them: ' + created.sources.map((name) => '`' + name + '`').join(', ') + '.'] : []),
    ...(created?.open.length ? ['', 'Only you can settle this, and the work may stop on it:', ...created.open.map((item) => '- ' + line(item, 600))] : []), '',
    '**Next**: ' + (autonomous ? 'nothing to do. The project is autonomous: only a critical decision comes to you, by mail.'
      : 'the project is supervised: approve each step on its issue.')
      + (created?.address ? ' The first version will be online at ' + created.address + '.' : '')
      + ' To stop everything, close the issue of the project.',
  ].join('\n');
}
