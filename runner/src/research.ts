// What a request needs to know about the world, pure part: which questions may leave the house, which answers count, and
// how the other agents and the maintainer read them. The search itself runs at the provider; pages never reach another agent.
import type { ResearchOutput } from './outputs.js';
import { redact } from './redact.js';

/** Questions asked for one preparation. */
export const maxLookups = 5;

/** How far the search goes: pages the provider keeps, or the sites themselves. */
export const searchModes = ['cached', 'live'] as const;
export type SearchMode = typeof searchModes[number];

/** Bounds of what a turn tells about its searches. */
export const maxSearches = 200;
export const maxQuery = 500;
export const maxPageUrl = 2000;

/** What an agent searched for and the pages it opened, as the provider tells it. */
export interface Searched {
  queries: string[];
  pages: string[];
}

export interface FoundFact {
  /** `W1`, `W2`… over the whole request. */
  id: string;
  question: string;
  text: string;
  /** Words of the page. */
  quote: string;
  source: string;
  /** Date the page gives for itself. */
  published?: string;
  readOn: string;
}

export interface Findings {
  facts: FoundFact[];
  /** What stays unknown or in doubt, also beside a fact on the same question. */
  notFound: { question: string; why: string }[];
}

const privatePatterns: [RegExp, string][] = [
  [/(?:\+\d{1,3}|\b0)[ .-]?\d(?:[ .-]?\d){7,11}\b/, 'a telephone number'],
  [/\b(?:(?:10|127)(?:\.\d{1,3}){3}|(?:169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2})\b|\b[a-z0-9-]+\.(?:lan|local|home|internal)\b/i, 'an address of a private network'],
  [/\b\d{1,4}(?: ?(?:bis|ter))?,? (?:rue|avenue|av\.|boulevard|bd|impasse|allée|chemin|route|place|quai|cours|square)\b/i, 'a postal address'],
  [/\b\d{1,5} (?:[A-Z][\w'-]* ){1,3}(?:street|st\.|road|rd\.|avenue|ave\.|lane|drive|square)\b/i, 'a postal address'],
];

/** Lower case, without accents, words apart: `Zébulon` and `ZEBULON` are one word. */
const plain = (text: string) => ' ' + text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';

/** What a question may not take out of the house; undefined when nothing does. */
export function privateIn(question: string, words: string[]): string | undefined {
  if (redact(question) !== question) return 'a credential or an e-mail address';
  const found = privatePatterns.find(([pattern]) => pattern.test(question))?.[1];
  if (found) return found;
  return words.some((word) => plain(word).trim() && plain(question).includes(plain(word))) ? 'a name or a word the maintainer keeps private' : undefined;
}

/** Why the questions of the front desk cannot be asked as they are. The reason never repeats what is private. */
export function unusableQuestions(questions: string[], allowed: boolean, words: string[]): string | undefined {
  if (!questions.length) return undefined;
  if (!allowed) return 'Nobody can search the web for this project: leave `research` empty.';
  const problems = questions.flatMap((question, index) => {
    const found = privateIn(question, words);
    return found ? ['Question ' + (index + 1) + ' of `research` holds ' + found + ', and a search leaves the house: ask it without, or leave it out.'] : [];
  });
  return problems.length ? problems.join(' ') : undefined;
}

/** A sentence without its links, named by their text or their site: only the page a fact names, once checked, gets one. */
export function withoutLinks(text: string): string {
  return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>"']+/gi, (link) => link.replace(/^[^:]*:\/\//, '').replace(/^www\./i, '').split(/[/?#]/)[0]!);
}

/** One name for one page: the fragment, a last slash and the scheme do not make another. Undefined for what is no page of the web. */
function pageOf(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, username, password, host, pathname, search } = new URL(url);
  if (!['https:', 'http:'].includes(protocol) || username || password) return undefined;
  return host.replace(/^www\./, '') + pathname.replace(/\/+$/, '') + search;
}

/** Why the answers cannot be used: a question left aside, or a source nobody opened. */
export function unusableFindings(questions: string[], { answers }: ResearchOutput, pages: string[], today: string): string | undefined {
  const problems: string[] = [];
  const opened = new Set(pages.map(pageOf));
  for (const question of questions) {
    const given = answers.filter((answer) => answer.question === question);
    if (given.length !== 1) problems.push('Answer this question once, in the same words: ' + JSON.stringify(question) + '.');
    else if (!given[0]!.facts.length && !given[0]!.missing) problems.push('Give a fact, or say in `missing` why there is none, for ' + JSON.stringify(question) + '.');
  }
  if (answers.some(({ question }) => !questions.includes(question))) problems.push('Some answers are to questions nobody asked.');
  for (const { text, url, published } of answers.flatMap(({ facts }) => facts)) {
    const page = pageOf(url);
    if (!page || !opened.has(page)) problems.push('You did not open the page ' + JSON.stringify(url) + ' you give for ' + JSON.stringify(text.slice(0, 80)) + ': open it, or use one you opened.');
    if (published > today) problems.push('The date ' + published + ' is in the future: `published` is the day the page was written, or empty.');
  }
  return problems.length ? problems.join(' ') : undefined;
}

/** The answers of every search of a request, oldest first, under names that never change. */
export function findingsOf(searches: { content: ResearchOutput; readOn: string }[]): Findings {
  const answers = searches.flatMap(({ content, readOn }) => content.answers.map((answer) => ({ ...answer, readOn })));
  return {
    facts: answers.flatMap(({ question, facts, readOn }) => facts.map(({ text, quote, url, published }) => (
      { question, text, quote, source: url, ...(published ? { published } : {}), readOn }))).map((fact, index) => ({ id: 'W' + (index + 1), ...fact })),
    notFound: answers.flatMap(({ question, missing }) => missing ? [{ question, why: missing }] : []),
  };
}

export const hasFindings = ({ facts, notFound }: Findings): boolean => facts.length + notFound.length > 0;

/** The day of a moment, where the process runs (`TZ`). */
export function dayOf(at: number): string {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((value) => String(value).padStart(2, '0')).join('-');
}

/** A link to a source, by the name of its site: nothing of the page itself is shown. */
export function sourceLink(url: string): string {
  const { hostname, href } = new URL(url);
  return '[' + hostname.replace(/^www\./, '') + '](' + href.replace(/[()<>|[\]\\`*_~@]/g, (sign) => '%' + sign.charCodeAt(0).toString(16).toUpperCase()) + ')';
}
