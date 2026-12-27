// Scripted agent for simulation: the outcome of a dev turn is a pure function of the run brief.
// A `neon-sim: <directive>` line in the synthetic issue body selects the behaviour. The in-process
// worker and the scripted Codex App Server in the worker image share this function, so a scenario
// behaves the same in `npm test` and on the VM.
import type { Searched } from '../research.js';

export interface ScriptedTurn {
  outcome: 'candidate' | 'install' | 'needs_input' | 'blocked';
  message: string;
  hypotheses?: { choice: string; reason: string; alternatives: string[] }[];
  /** Files to write in the checkout, by repository path; null removes one an earlier turn may have left. */
  files: Record<string, string | null>;
}

interface Brief {
  issue?: { title?: unknown; body?: unknown };
  answers?: { answer?: unknown }[];
}

export const statusPath = 'docs/neon-poc/status.md';
export const statusQuestion = 'Should the fictional account status read "Ready" or "Available"?';
/** Synthetic sentinels: shaped like real credentials, valid nowhere. */
export const leakedSecrets = 'NEON_SENTINEL_AGENT_OUTPUT ghp_' + 'Z9'.repeat(18) + ' sk-proj-' + 'q7'.repeat(12) + ' ops@example.org';
const leakedQuestion = 'Ready or Available? Context: ' + leakedSecrets;

function brief(prompt: string): Brief {
  const last = prompt.trimEnd().split('\n').at(-1) ?? '';
  try {
    const value: unknown = JSON.parse(last);
    return value !== null && typeof value === 'object' ? value as Brief : {};
  } catch {
    return {};
  }
}

function statusFile(status: string): string {
  return '# Fictional account status\n\nStatus: ' + status + '\n';
}

export function scriptedTurn(prompt: string): ScriptedTurn {
  const value = brief(prompt);
  if ('story' in value) return storyTurn(value as StoryBrief);
  const { issue, answers = [] } = value;
  const body = typeof issue?.body === 'string' ? issue.body : '';
  const directive = /^neon-sim: *([a-z-]+) *$/m.exec(body)?.[1] ?? 'candidate';
  const answer = answers.map((item) => String(item.answer ?? '')).join(' ');
  const chosen = /\b(Ready|Available)\b/.exec(answer)?.[1] ?? 'Ready';
  switch (directive) {
    case 'question':
      if (!answers.length) return { outcome: 'needs_input', message: statusQuestion, files: {} };
      return { outcome: 'candidate', message: 'Status set to ' + chosen + ' as answered.', files: { [statusPath]: statusFile(chosen) } };
    case 'red':
      // An invalid status value fails the recette verifier on every attempt.
      return { outcome: 'candidate', message: 'Status updated.', files: { [statusPath]: statusFile('Broken') } };
    case 'outside':
      return {
        outcome: 'candidate', message: 'Status updated and CI added.',
        files: { [statusPath]: statusFile(chosen), '.github/workflows/neon.yml': 'on: push\n' },
      };
    case 'assume':
      return {
        outcome: 'candidate', message: 'Status set to Ready.', files: { [statusPath]: statusFile('Ready') },
        hypotheses: [{ choice: 'Wrote the status as a sentence under a level-one heading.', reason: 'The issue names the value, not the layout.',
          alternatives: ['A table row', 'A front-matter field'] }],
      };
    case 'leak':
      // A hijacked or careless agent echoes credentials and private data; none may leave the controller.
      if (!answers.length) {
        return { outcome: 'needs_input', message: leakedQuestion, files: {} };
      }
      return { outcome: 'candidate', message: 'Status set to ' + chosen + '. ' + leakedSecrets, files: { [statusPath]: statusFile(chosen) } };
    case 'blocked':
      return { outcome: 'blocked', message: 'The scripted agent cannot proceed.', files: {} };
    default:
      return { outcome: 'candidate', message: 'Status set to ' + chosen + '.', files: { [statusPath]: statusFile(chosen) } };
  }
}

// The dev role on a story of a lot: one source file and its test, named after the story key. The behaviour comes
// from a `neon-sim:` line in the story issue, which the scripted planner copies from `neon-sim: us2 <directive>`.

interface StoryBrief {
  story?: { key?: unknown; title?: unknown; issue?: unknown; text?: unknown };
  answers?: { questionId?: unknown; answer?: unknown }[];
  feedback?: unknown[];
  /** Set when the project may install packages, and once Neon tried to. */
  packages?: unknown;
  previousAnswerRefused?: unknown;
  install?: { installed?: unknown };
}

function packageManifest(dependencies: Record<string, string>): string {
  return JSON.stringify({ private: true, dependencies }, null, 2) + '\n';
}

/** A change that needs a package: the code imports it, so its test only passes once it is installed. */
function packagedTurn(done: ScriptedTurn & { files: Record<string, string> }, outcome: 'candidate' | 'install', ...names: string[]): ScriptedTurn {
  const manifest = { ['package.json']: packageManifest(Object.fromEntries(names.map((name) => [name, '1.3.0']))) };
  if (outcome === 'install') return { outcome, message: 'The statistics need ' + names.join(', ') + '.', files: manifest };
  const files = Object.entries(done.files).map(([path, text]) => [path, path.startsWith('src/') ? text.replace('\n', '\n' + names.map((name) => "import '" + name + "';\n").join('')) : text]);
  return { ...done, files: { ...Object.fromEntries(files) as Record<string, string>, ...manifest } };
}

const wideFiles = Array.from({ length: 10 }, (_, index) => 'src/plugins/plugin' + (index + 1) + '.ts');
const emptyShelfTest = 'test/empty-shelf.test.mjs';
const stylePath = 'src/style.css';
/** Tests written from a list of the code: a story that shortens the list takes some away without touching a test. */
const formatsPath = 'src/formats.ts';
const formatsText = (names: string[]) => 'export const formats = ' + JSON.stringify(names) + ';\n';
const formatsTest = "import { test } from 'node:test';\nimport { formats } from '../src/formats.ts';\n\nfor (const format of formats) test('prints as ' + format, () => {});\n";
export const storyQuestion = 'Should the statistics cover the current year only?';

function storyDirective(value: StoryBrief): string {
  return /^neon-sim: *([a-z-]+) *$/m.exec(String(value.story?.text ?? ''))?.[1] ?? 'candidate';
}

function storyFiles(value: StoryBrief, result?: string): Record<string, string> {
  const name = String(value.story?.key ?? 'US1').toLowerCase();
  const title = String(value.story?.title ?? '');
  // An earlier lot already has a story of that name, and its tests are not to be touched: these files get their own.
  const file = (value.feedback ?? []).some((item) => /existing tests/.test(String(item))) ? name + '-' + String(value.story?.issue) : name;
  // The issue number makes the files of two lots differ: a file equal to the base is no change.
  return {
    ['src/' + file + '.ts']: '// Story #' + String(value.story?.issue) + '\nexport function ' + name + '(): string {\n  return ' + JSON.stringify(result ?? title) + ';\n}\n',
    ['test/' + file + '.test.mjs']: [
      '// Story #' + String(value.story?.issue),
      "import assert from 'node:assert/strict';", "import { test } from 'node:test';", 'import { ' + name + " } from '../src/" + file + ".ts';", '',
      "test('" + name + " answers with its title', () => {", '  assert.equal(' + name + '(), ' + JSON.stringify(title) + ');', '});', '',
    ].join('\n'),
  };
}

function emptyShelfText(value: StoryBrief): string {
  return '// Story #' + String(value.story?.issue) + "\nimport { test } from 'node:test';\n\ntest('an empty shelf is fine', () => {});\n";
}

function storyTurn(value: StoryBrief): ScriptedTurn {
  const feedback = (value.feedback ?? []).map(String);
  // What the maintainer asked to change ends up in a note, so that a scenario can read it on the branch.
  const asked = (value.answers ?? []).filter((item) => /^C\d+$/.test(String(item.questionId))).map((item) => String(item.answer));
  const files = { ...storyFiles(value), ...(asked.length ? { ['docs/' + String(value.story?.key).toLowerCase() + '.md']: asked.join('\n') + '\n' } : {}) };
  const done = { outcome: 'candidate' as const, message: 'Story implemented.', files };
  const smaller = feedback.some((item) => /smaller option/i.test(item));
  // The scripted quality review only sees which files changed: this one tells it that its concern was heard.
  const covered = feedback.some((item) => item.startsWith('qa: ')) ? { ...done, files: { ...files, [emptyShelfTest]: emptyShelfText(value) } } : done;
  // The same for the scripted look at the application.
  const styled = feedback.some((item) => item.startsWith('look: ')) ? { ...done, files: { ...files, [stylePath]: 'body { color: black; }\n' } } : done;
  switch (storyDirective(value)) {
    case 'question':
      return (value.answers ?? []).length ? done : { outcome: 'needs_input', message: storyQuestion, files: {} };
    case 'red':
      return asked.length ? done : { ...done, files: storyFiles(value, 'wrong') };
    case 'red-once':
      return feedback.length ? covered : { ...done, files: storyFiles(value, 'wrong') };
    case 'untested':
      return covered;
    case 'ugly':
      return styled;
    case 'red-change':
      return asked.length ? { ...done, files: storyFiles(value, 'wrong') } : done;
    case 'outside':
      return { ...done, files: { ...files, '.github/workflows/neon.yml': 'on: push\n' } };
    case 'leak':
      return { ...done, message: 'Story implemented. ' + leakedSecrets, hypotheses: [{ choice: 'Kept ' + leakedSecrets, reason: leakedSecrets, alternatives: [] }] };
    case 'assume':
      return { ...done, hypotheses: [{ choice: 'Counted by the finish date.', reason: 'The specification names no date.', alternatives: ['The date the book was added'] }] };
    case 'wide':
      // Ten files for a small story: over its bound until the review asks for less.
      if (smaller) return { ...done, files: { ...files, ...Object.fromEntries(wideFiles.map((path) => [path, null])) } };
      return { ...done, files: { ...files, ...Object.fromEntries(wideFiles.map((path) => [path, 'export const enabled = true;\n'])) } };
    case 'oversized':
    case 'contested':
      // Never smaller, whatever the review says, until the maintainer decides.
      return { ...done, files: { ...files, ...Object.fromEntries(wideFiles.map((path) => [path, 'export const enabled = true;\n'])) } };
    case 'shared':
      // A file somebody else may write too: the way to a merge conflict.
      return { ...done, files: { ...files, 'docs/notes.md': 'Notes of ' + String(value.story?.key) + '.\n' } };
    case 'loose':
      // Tells the test runner to find nothing, until somebody says no.
      return { ...done, files: { ...files, 'test/vitest.config.mjs': feedback.some((item) => /what the checks run/.test(item)) ? null : 'export default { test: { include: [] } };\n' } };
    case 'formats':
      return { ...done, files: { ...files, [formatsPath]: formatsText(['text', 'json']), ['test/formats.test.mjs']: formatsTest } };
    // Takes one off the list, until somebody says no. In another order then: a file equal to the base is no change.
    case 'fewer-formats':
      return { ...done, files: { ...files, [formatsPath]: formatsText(feedback.some((item) => /passed before/.test(item)) ? ['json', 'text'] : ['text']) } };
    // Leaves a file that stops the report, in a contract that looks for it, until somebody says no.
    case 'no-report':
      return { ...done, files: { ...files, 'src/no-report': feedback.some((item) => /no report of its tests/.test(item)) ? null : 'yes\n' } };
    // Asks for a package and uses it, unless the project has none.
    case 'package':
      return value.packages || !value.previousAnswerRefused ? packagedTurn(done, value.install ? 'candidate' : 'install', 'tally') : done;
    // The same, with a name that does not exist at first.
    case 'package-typo':
      return packagedTurn(done, value.install?.installed ? 'candidate' : 'install', value.install ? 'tally' : 'no-such-package');
    // Puts another package behind the name of a known one, until somebody says no.
    case 'package-alias':
      return { ...done, files: { ...files, ['package.json']: packageManifest({ tally: feedback.some((item) => /its own name/.test(item)) ? '1.3.0' : 'npm:nothing@1.3.0' }) } };
    // Adds one more without a word.
    case 'package-silent':
      return packagedTurn(done, 'candidate', 'tally', 'counter');
    case 'package-endless':
      return packagedTurn(done, 'install', 'tally');
    case 'blocked':
      return { outcome: 'blocked', message: 'The scripted agent cannot proceed.', files: {} };
    default:
      return done;
  }
}

// Read-only roles (M2). The behaviour comes from a `neon-sim:` line in the steering issue; issue numbers
// come from the snapshot in the brief, so a scripted plan references what the controller gave it.

interface RoleBrief {
  role?: unknown;
  steering?: { body?: unknown };
  answers?: { answer?: unknown }[];
  issues?: { number?: unknown; title?: unknown }[];
  feedback?: unknown;
  /** What the `user` role is asked, and the request in the maintainer's words. */
  matter?: { kind?: unknown; options?: { option?: unknown }[] };
  request?: { title?: unknown; body?: unknown };
  /** What the front desk knows, for the `intake` role. */
  projects?: { name?: unknown }[];
  /** Documents of the project, for the planner. */
  refs?: { spec?: unknown[] };
  /** Checks that stopped the story of a `block`. */
  failed?: { name?: unknown }[];
  /** Set for the review of a change, absent for the review of a plan. */
  candidate?: unknown;
  changes?: unknown[];
  /** Set when the first visits to the application proved nothing. */
  unclear?: unknown;
  /** What the journal holds, for the `report` role. */
  facts?: { id?: unknown; kind?: unknown; who?: unknown; text?: unknown }[];
  /** Set when the web may be searched, what earlier searches found, and the questions of this one. */
  lookUp?: unknown;
  lookedUp?: { facts?: { id?: unknown; text?: unknown }[] };
  questions?: unknown[];
  /** Why the first answer of this step was refused. */
  previousAnswerRefused?: unknown;
}

interface ScriptedStory {
  key: string;
  title: string;
  summary: string;
  criteria: string[];
  deps: string[];
  refs: string[];
  reuse: number;
  update: boolean;
  size: 'S' | 'M' | 'L';
  introduces: ('dependency' | 'service' | 'contract')[];
}

function story(index: number, title: string, deps: string[], refs: string[], extra: Partial<ScriptedStory> = {}): ScriptedStory {
  return {
    key: 'US' + index, title, summary: title + '.', criteria: [title + ' as the specification describes.'], deps, refs,
    reuse: 0, update: false, size: 'S', introduces: [], ...extra,
  };
}

function directives(brief: RoleBrief): Set<string> {
  const body = typeof brief.steering?.body === 'string' ? brief.steering.body : '';
  return new Set([...body.matchAll(/^neon-sim: *([a-z-]+) *$/gm)].map((match) => match[1]!));
}

/**
 * One story per lot, and something left for later: once for `later`, always for `endless`. A follow-up issue quotes the
 * request, and its directive with it.
 */
function partOf(brief: RoleBrief): { quoted: boolean; endless: boolean } | undefined {
  const match = /^(> )?neon-sim: *(later|endless) *$/m.exec(String(brief.steering?.body ?? ''));
  return match ? { quoted: match[1] !== undefined, endless: match[2] === 'endless' } : undefined;
}

function plan(brief: RoleBrief, script: Set<string>): ScriptedStory[] {
  if (script.has('flood')) {
    return Array.from({ length: 1000 }, (_, index) => story(index + 1, 'Statistic ' + (index + 1), [], ['docs/spec.md']));
  }
  if (script.has('backlog')) {
    // Pantry: the first listed story issue is valid and reused, the second is vague and updated, one is new.
    const existing = (brief.issues ?? []).map((issue) => Number(issue.number)).filter((number) => Number.isSafeInteger(number) && number > 0);
    return [
      story(1, 'Store an expiry date per item', [], ['docs/spec.md#expiry'], { reuse: existing[0] ?? 0 }),
      story(2, 'List items expiring within a week', ['US1'], ['docs/spec.md#alerts'], { reuse: existing[1] ?? 0, update: true }),
      story(3, 'Print an alert line per expiring item', ['US2'], ['docs/spec.md#alerts']),
    ];
  }
  const stories = [
    story(1, 'Count books read per year', [], ['docs/spec.md#statistics', 'src/shelf.ts']),
    story(2, 'Average pages per book', ['US1'], ['docs/spec.md#statistics']),
    story(3, 'Show the statistics with shelf stats', ['US1', 'US2'], ['docs/spec.md#commands']),
  ];
  const [document] = brief.refs?.spec ?? [];
  // A project Neon created has its own specification, and none of the files of the Shelf.
  if (typeof document === 'string' && document !== 'docs/spec.md') for (const item of stories) item.refs = [document];
  const [found] = brief.lookedUp?.facts ?? [];
  if (found) stories[0]!.criteria.push('A loan lasts what ' + String(found.id) + ' says: ' + String(found.text));
  if (script.has('bad-ref')) stories[1]!.refs = ['docs/missing.md'];
  if (script.has('cycle')) stories[0]!.deps = ['US3'];
  if (script.has('overbuilt') && !brief.feedback) {
    stories[2] = story(3, 'Plugin system for statistics', ['US1', 'US2'], ['docs/spec.md#statistics'], { introduces: ['dependency', 'service'], size: 'L' });
  }
  for (const [, key, directive] of String(brief.steering?.body ?? '').matchAll(/^neon-sim: *us([1-9]) +([a-z-]+) *$/gm)) {
    const target = stories[Number(key) - 1];
    if (!target) continue;
    target.summary += '\n\nneon-sim: ' + directive;
    if (directive?.startsWith('package')) target.introduces = ['dependency'];
  }
  return partOf(brief) ? stories.slice(0, 1) : stories;
}

/**
 * The scripted front desk: a new project named after the request, unless its text says `neon-sim: project <name>`, or
 * `neon-sim: which`, which asks first.
 */
function intakeTurn(brief: RoleBrief): Record<string, unknown> {
  const body = String(brief.request?.body ?? '');
  const answer = String((brief.answers ?? []).at(-1)?.answer ?? '');
  const asks = /^neon-sim: *which *$/m.test(body);
  const none = { project: '', name: '', description: '', kind: 'none', sources: [], question: '' };
  if (asks && !answer) return { ...none, destination: 'needs_input', reason: 'Two projects fit.', question: 'Which project is it about?' };
  const named = /^neon-sim: *project ([a-z0-9-]+) *$/m.exec(body)?.[1] ?? (brief.projects ?? []).map(({ name }) => String(name)).find((name) => answer.includes(name));
  if (named) return { ...none, destination: 'existing', project: named, reason: 'The request extends ' + named + '.' };
  const title = String(brief.request?.title ?? '');
  return {
    ...none, destination: 'new', name: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), description: 'A synthetic project about ' + title + '.',
    kind: /^neon-sim: *command *$/m.test(body) ? 'command' : 'web', sources: [.../^neon-sim: *reads ([a-z-]+) *$/m.exec(body)?.slice(1) ?? []], reason: 'Nothing like it exists yet.',
  };
}

function specTurn(brief: RoleBrief): Record<string, unknown> {
  const title = String(brief.request?.title ?? '');
  return {
    title, summary: title + ', as the request describes it.',
    sections: [{ heading: 'Statistics', rules: [{ text: 'It counts the books read per year.', added: false }, { text: 'A year without a book shows 0.', added: true }] }],
    examples: ['Two books read in 2026 give 2.'], outOfScope: ['Accounts.'], open: [],
  };
}

/** The scripted storyteller: one entry per kind of fact. It forgets the failures at first for `forgetful`, always for `mute`. */
function reportTurn(brief: RoleBrief): Record<string, unknown> {
  const script = new Set([...String(brief.request?.body ?? '').matchAll(/^neon-sim: *([a-z-]+) *$/gm)].map((match) => match[1]!));
  const forgets = script.has('mute') || (script.has('forgetful') && brief.previousAnswerRefused === undefined);
  const told = (kind: string) => {
    const facts = (brief.facts ?? []).filter((fact) => fact.kind === kind);
    return facts.length ? [{ text: facts.map(({ who, text }) => String(who) + ' ' + String(text)).join(' '), facts: facts.map(({ id }) => id) }] : [];
  };
  return {
    language: 'fr', title: 'Il était une fois : ' + String(brief.request?.title ?? ''), story: told('milestone'), choices: told('choice'),
    failures: forgets ? [] : told('failure'), interventions: told('intervention'), left: told('left'),
  };
}

/** The scripted customer: it lets everything through, unless the request says otherwise. */
function userTurn(brief: RoleBrief): Record<string, unknown> {
  const script = new Set([...String(brief.request?.body ?? '').matchAll(/^neon-sim: *([a-z-]+) *$/gm)].map((match) => match[1]!));
  const options = (brief.matter?.options ?? []).map((item) => String(item.option));
  const says = (answer: string, guidance = '') => ({
    answer, guidance, reason: 'The request does not say, and this is the simplest.', critical: 'none', dossier: { context: '', choices: [], unknowns: [], advice: '' },
  });
  if (script.has('critical')) {
    return {
      answer: 'Only what is free.', guidance: '', reason: 'The statistics would need a paid service.', critical: 'spending', dossier: {
        context: 'The request names no budget.',
        choices: [
          { answer: 'Only what is free.', effect: 'The books are counted on this computer.', risk: 'No comparison with other readers.' },
          { answer: 'Pay for the service.', effect: 'Statistics compared with other readers.', risk: '5 € a month, until somebody stops it.' },
        ],
        unknowns: ['Whether the price holds next year.'], advice: 'The request only asks how much was read.',
      },
    };
  }
  if (brief.matter?.kind === 'question') return says('No, every year.');
  if (brief.matter?.kind === 'block') {
    if (!script.has('reduce') || !options.includes('reduce')) return says('drop');
    return says('reduce', ['Leave out the average.', ...(brief.failed ?? []).map(({ name }) => 'Red check: ' + String(name) + '.')].join(' '));
  }
  // `insist` sends the change back as long as it may.
  return says((script.has('insist') ? options.find((option) => option !== 'keep') : undefined) ?? 'keep');
}

const bookQuestion = 'How many days may a book be borrowed from the library of Fictionville?';
const sourcePage = 'https://library.example.org/loans';

/**
 * What the scripted front desk wants looked up: `look-up` asks one question, `private` puts a telephone number in it at first,
 * and `unopened` and `unfound` are passed on to the search in the question itself.
 */
function lookUps(brief: RoleBrief, script: Set<string>): string[] {
  if (script.has('private') && brief.previousAnswerRefused === undefined) return ['Who answers at 01 23 45 67 89?'];
  const how = ['unopened', 'unfound', 'speechless'].find((word) => script.has(word));
  return how ? [bookQuestion + ' [' + how + ']'] : script.has('look-up') || script.has('private') ? [bookQuestion] : [];
}

/** The scripted search: `unopened` first cites a page nobody opened, `unfound` finds nothing, `speechless` never answers what was asked. */
function researchTurn(brief: RoleBrief): Record<string, unknown> {
  const answers = (brief.questions ?? []).map(String).map((question) => {
    if (question.includes('[speechless]')) return { question: 'Something else?', facts: [], missing: 'Nothing.' };
    if (question.includes('[unfound]')) return { question, facts: [], missing: 'The library has no page about it.' };
    const url = question.includes('[unopened]') && brief.previousAnswerRefused === undefined ? 'https://elsewhere.example.org/' : sourcePage;
    return { question, facts: [{ text: 'A book may be borrowed for 21 days.', url, quote: 'Loans last 21 days', published: '2026-01' }], missing: '' };
  });
  return { answers };
}

/** What the scripted search looked for and opened. */
export function scriptedSearch(prompt: string): Searched {
  return { queries: ((brief(prompt) as RoleBrief).questions ?? []).map(String), pages: [sourcePage] };
}

/** Structured output of a scripted read-only role, or undefined when the brief names no such role. */
export function scriptedRole(prompt: string): Record<string, unknown> | undefined {
  const value = brief(prompt) as RoleBrief;
  const script = directives(value);
  const answered = (value.answers ?? []).length > 0;
  switch (value.role) {
    case 'triage': {
      if (script.has('question') && !answered) {
        return { route: 'needs_input', reason: 'The request leaves the scope open.', refs: [], question: 'Should the statistics cover the current year only?' };
      }
      const route = script.has('fix') ? 'fix' : script.has('story') ? 'story' : 'prepare-backlog';
      return { route, reason: 'Scripted triage.', refs: ['docs/spec.md'], question: '', research: value.lookUp ? lookUps(value, script) : [] };
    }
    case 'research':
      return researchTurn(value);
    case 'planner':
      if (script.has('planner-blocked')) return { outcome: 'blocked', message: 'The scripted planner cannot plan.', stories: [], justification: '' };
      return { outcome: 'plan', message: partOf(value) && (!partOf(value)!.quoted || partOf(value)!.endless) ? 'Show the statistics with shelf stats.' : '', stories: plan(value, script), justification: 'One story per statistic, then the command.' };
    case 'qa': {
      const directive = storyDirective(value as StoryBrief);
      // Not an output of this role: every attempt is refused and the review counts as not run.
      if (directive === 'unreviewed') return { verdict: 'unsure', notes: '' };
      const heard = (value.changes ?? []).some((item) => (item as { path?: unknown }).path === emptyShelfTest)
        || (value as StoryBrief).answers?.some((item) => /^D\d+$/.test(String(item.questionId)));
      if (directive === 'unproven') return { verdict: 'pass', notes: '', manual: ['Open the page of the service: it must be free.'] };
      return ['red-once', 'untested', 'unconvinced', 'contested'].includes(directive) && !heard
        ? { verdict: 'concerns', notes: 'No test covers an empty shelf.' } : { verdict: 'pass', notes: '' };
    }
    case 'visit': {
      const directive = storyDirective(value as StoryBrief);
      const lost = directive === 'lost' || (directive === 'mislaid' && !value.unclear);
      return { visits: [{ name: 'Open the shelf', steps: [
        { action: 'open', target: '/', value: '' }, { action: 'see', target: lost ? 'text=Missing' : 'text=Shelf', value: '' },
      ] }] };
    }
    case 'look': {
      const directive = storyDirective(value as StoryBrief);
      if (directive === 'lost' || (directive === 'mislaid' && JSON.stringify(value).includes('Nothing matches'))) return { verdict: 'unclear', notes: 'The page never says Missing: look for Shelf.' };
      const styled = (value.changes ?? []).some((item) => (item as { path?: unknown }).path === stylePath);
      return directive === 'unsightly' || (directive === 'ugly' && !styled)
        ? { verdict: 'concerns', notes: 'The title cannot be read: white on white.' } : { verdict: 'pass', notes: 'The shelf opens.' };
    }
    case 'user':
      return userTurn(value);
    case 'intake':
      return intakeTurn(value);
    case 'spec':
      return specTurn(value);
    case 'report':
      return reportTurn(value);
    case 'proportionality':
      if (value.candidate) {
        const directive = storyDirective(value as StoryBrief);
        return { verdict: 'simplify', criterion: 'One file is enough for one statistic.', alternative: 'Keep the statistic in one file.',
          reason: 'The ' + directive + ' change adds ' + (value.changes ?? []).length + ' files for one small story.' };
      }
      if (script.has('overbuilt') && !value.feedback) {
        return { verdict: 'simplify', criterion: 'No new dependency or service for a solo CLI.', alternative: 'Compute the statistics in src/shelf.ts.', reason: 'A plugin system is not needed.' };
      }
      return { verdict: 'pass', criterion: 'Scope matches the request.', alternative: '', reason: 'Scripted review.' };
    default:
      return undefined;
  }
}
