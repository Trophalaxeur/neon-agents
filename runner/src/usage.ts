// What the agents used in a day, for the morning mail. The journal holds what each turn reported; Codex counts the whole
// thread each time, so a resumed thread only adds what it gained since its previous turn.
import type { Attempt, State } from './state.js';
import { personas } from './trace/projection.js';

export interface Tokens {
  turns: number;
  /** Text the model read for the first time. */
  fresh: number;
  /** Text it read again from the provider's cache, which weighs far less on a quota. */
  cached: number;
  written: number;
  /** What the same tokens cost at the public API prices; a turn on a model without a known price adds nothing. */
  dollars: number;
}

/**
 * OpenAI's public API prices, in dollars per million tokens, without the surcharges of long contexts and cache writes,
 * which a ChatGPT subscription does not count: https://developers.openai.com/api/docs/pricing
 */
const pricesReadOn = '2026-12-25';
type Amounts = Pick<Tokens, 'fresh' | 'cached' | 'written'>;
const prices: ReadonlyMap<string, Amounts> = new Map([
  ['gpt-6.3-astra', { fresh: 8, cached: 0.4, written: 40 }],
  ['gpt-6.2-astra', { fresh: 8, cached: 0.4, written: 40 }],
  ['gpt-6.2-sol', { fresh: 2, cached: 0.1, written: 10 }],
  ['gpt-6.1-sol', { fresh: 2, cached: 0.1, written: 10 }],
  ['gpt-6.1-terra', { fresh: 1, cached: 0.05, written: 5 }],
  ['gpt-6-luna', { fresh: 0.1, cached: 0.01, written: 0.5 }],
]);

interface Turn extends Tokens {
  at: number;
  role: string;
  request: string;
  model: string;
  /** Dollars, for each kind of tokens. */
  cost: Amounts;
  runId?: string;
  attemptId?: string;
}

/** The longest quota window of the subscription, as the provider reported it after a turn. */
interface Quota {
  at: number;
  usedPercent: number;
  weekly: boolean;
  resetsAt?: number;
  /** The same window as the turn began, when the account answered. */
  before?: { at: number; usedPercent: number };
}

const number = (value: unknown): number => typeof value === 'number' ? value : 0;
const none = (): Tokens => ({ turns: 0, fresh: 0, cached: 0, written: 0, dollars: 0 });
const total = (tokens: Tokens): number => tokens.fresh + tokens.cached + tokens.written;

function add(sum: Tokens, turn: Tokens): Tokens {
  return {
    turns: sum.turns + turn.turns, fresh: sum.fresh + turn.fresh, cached: sum.cached + turn.cached, written: sum.written + turn.written,
    dollars: sum.dollars + turn.dollars,
  };
}

/** Local midnight that starts the day `offset` days away from `at`; the time zone is the one of the process (`TZ`). */
function dayStart(at: number, offset = 0): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

const two = (value: number) => String(value).padStart(2, '0');

function dayLabel(at: number): string {
  const date = new Date(at);
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate());
}

function clock(at: number): string {
  const date = new Date(at);
  return two(date.getHours()) + ':' + two(date.getMinutes());
}

export function count(value: number): string {
  return String(value).replace(/\B(?=(?:\d{3})+$)/g, ' ');
}

const about = (dollars: number): string => dollars > 0 && dollars < 0.01 ? 'under $0.01' : 'about $' + dollars.toFixed(2);

function costOf(model: string, tokens: Amounts): Amounts {
  const price = prices.get(model) ?? { fresh: 0, cached: 0, written: 0 };
  return { fresh: tokens.fresh * price.fresh / 1e6, cached: tokens.cached * price.cached / 1e6, written: tokens.written * price.written / 1e6 };
}

/** What one turn costs at the public API prices, in dollars; nothing for a model without a known price. */
export function dollarsOf(model: string, tokens: Amounts): number {
  const { fresh, cached, written } = costOf(model, tokens);
  return fresh + cached + written;
}

function turnsOf(state: State, names: ReadonlyMap<number, string>): { turns: Turn[]; silent: number[]; quotas: Quota[] } {
  const attempts = new Map<string, Attempt>(state.listAttempts().map((attempt) => [attempt.attemptId, attempt]));
  // The title a request started with: later runs of the same issue carry the title of a story.
  const titles = new Map<string, string>();
  for (const run of state.listRuns().sort((a, b) => a.createdAt - b.createdAt)) {
    const key = run.repoId + '#' + run.issueNumber;
    if (!titles.has(key)) titles.set(key, run.brief.title);
  }
  const seen = new Map<string, { input: number; cached: number; output: number }>();
  const turns: Turn[] = [];
  const silent: number[] = [];
  const quotas: Quota[] = [];
  for (const event of state.listEvents()) {
    if (event.type !== 'step.finished' || typeof event.data.provider !== 'string' || event.repoId === undefined) continue;
    const usage = event.data.usage as Record<string, unknown> | undefined;
    if (typeof usage?.inputTokens !== 'number') {
      silent.push(event.at);
      continue;
    }
    const attempt = event.attemptId === undefined ? undefined : attempts.get(event.attemptId);
    const now = { input: number(usage.inputTokens), cached: number(usage.cachedInputTokens), output: number(usage.outputTokens) };
    const thread = usage.scope === 'thread' ? attempt?.sessionId : undefined;
    const before = thread === undefined ? undefined : seen.get(thread);
    if (thread !== undefined) seen.set(thread, now);
    const gained = before && now.input >= before.input && now.cached >= before.cached && now.output >= before.output
      ? { input: now.input - before.input, cached: now.cached - before.cached, output: now.output - before.output } : now;
    const issue = event.repoId + '#' + event.issueNumber;
    const used = { fresh: Math.max(0, gained.input - gained.cached), cached: gained.cached, written: gained.output };
    const model = typeof usage.model === 'string' ? usage.model : 'an unnamed model';
    const cost = costOf(model, used);
    turns.push({
      ...used, turns: 1, dollars: cost.fresh + cost.cached + cost.written, cost, model,
      at: event.at, role: attempt?.stage ?? event.stepId ?? 'unknown', runId: event.runId, attemptId: event.attemptId,
      request: (names.get(event.repoId) ?? 'repository ' + event.repoId) + ' #' + event.issueNumber + ' ' + (titles.get(issue) ?? ''),
    });
    const quota = usage.quota as Record<string, unknown> | undefined;
    if (typeof quota?.usedPercent === 'number') {
      quotas.push({
        at: event.at, usedPercent: quota.usedPercent, weekly: quota.windowMinutes === 7 * 24 * 60,
        ...(typeof quota.resetsAt === 'number' ? { resetsAt: quota.resetsAt } : {}),
        // A higher figure at the beginning belongs to the window before.
        ...(attempt && typeof quota.usedBefore === 'number' && quota.usedBefore <= quota.usedPercent
          ? { before: { at: attempt.startedAt, usedPercent: quota.usedBefore } } : {}),
      });
    }
  }
  return { turns, silent, quotas };
}

/**
 * Who took the quota of the window `last` falls in. The account only gives one figure for all its uses, so what it gained
 * while an agent of Neon worked is counted as Neon's, the rest as the others'. `earlier` was used before the first measure.
 */
function sharesOf(state: State, quotas: Quota[], last: Quota):
  { neon: number; others: number; earlier?: { usedPercent: number; until: number } } | undefined {
  const window = quotas.filter(({ at, resetsAt }) => at <= last.at && Math.abs((resetsAt ?? 0) - (last.resetsAt ?? 0)) < 3_600_000);
  const first = window.findIndex(({ before }) => before !== undefined);
  const start = window[first]?.before;
  if (!start) return undefined;
  const readings = window.slice(first).flatMap(({ at, usedPercent, before }) => [...(before ? [before] : []), { at, usedPercent }]).sort((a, b) => a.at - b.at);
  const spans = state.listAttempts().filter(({ provider }) => provider === 'codex');
  let [level, since, neon] = [start.usedPercent, start.at, 0];
  for (const { at, usedPercent } of readings) {
    const working = spans.some(({ startedAt, endedAt }) => startedAt < at && (endedAt ?? Infinity) > since);
    if (working) neon += Math.max(0, usedPercent - level);
    [level, since] = [Math.max(level, usedPercent), at];
  }
  const earlier = first > 0 ? start.usedPercent : 0;
  return { neon, others: level - earlier - neon, ...(first > 0 ? { earlier: { usedPercent: earlier, until: start.at } } : {}) };
}

function table(turns: Turn[], name: (turn: Turn) => string): string[] {
  const rows = new Map<string, Tokens>();
  for (const turn of turns) rows.set(name(turn), add(rows.get(name(turn)) ?? none(), turn));
  return [...rows].sort(([, a], [, b]) => total(b) - total(a))
    .map(([label, sum]) => '- ' + label.trim() + ': ' + count(total(sum)) + ' tokens, ' + sum.turns + (sum.turns > 1 ? ' turns' : ' turn') + ', ' + about(sum.dollars));
}

export function tokensByAttempt(state: State): Map<string, Tokens> {
  return new Map(turnsOf(state, new Map()).turns.flatMap((turn) => turn.attemptId === undefined ? [] : [[turn.attemptId, turn]]));
}

/** What the agents used in some runs, all kinds of tokens together. */
export function usageOf(state: State, runIds: ReadonlySet<string>): { turns: number; tokens: number } {
  const sum = turnsOf(state, new Map()).turns.filter(({ runId }) => runId !== undefined && runIds.has(runId)).reduce(add, none());
  return { turns: sum.turns, tokens: total(sum) };
}

/** The mail about the day `at` falls in: what Neon used, for which request, by which agent, beside the days before. */
export function usageReport(state: State, at: number, names: ReadonlyMap<number, string>): { subject: string; body: string } {
  const { turns, silent, quotas } = turnsOf(state, names);
  const within = (offset: number) => ({ from: dayStart(at, offset), to: dayStart(at, offset + 1) });
  const inDay = (offset: number) => (item: { at: number }) => item.at >= within(offset).from && item.at < within(offset).to;
  const today = turns.filter(inDay(0));
  const sum = today.reduce(add, none());
  const unknown = silent.filter((time) => inDay(0)({ at: time })).length;
  const quota = quotas.filter(inDay(0)).at(-1);
  const shares = quota && sharesOf(state, quotas, quota);
  const cost = (kind: keyof Amounts) => about(today.reduce((all, turn) => all + turn.cost[kind], 0));
  const models = [...new Set(today.map(({ model }) => model))].sort();
  const day = dayLabel(dayStart(at));
  const share = quota ? ', quota at ' + quota.usedPercent + ' %' : '';
  return {
    subject: 'usage of ' + day + ': ' + count(total(sum)) + ' tokens' + (sum.turns ? ', ' + about(sum.dollars) : '') + share,
    body: [
      sum.turns ? 'Neon used ' + count(total(sum)) + ' tokens on ' + day + ', in ' + sum.turns + (sum.turns > 1 ? ' agent turns' : ' agent turn')
          + ': ' + about(sum.dollars) + '.'
        : 'No agent worked on ' + day + '.',
      ...(sum.turns ? [
        '- read for the first time: ' + count(sum.fresh) + ', ' + cost('fresh'), '- read again from the cache: ' + count(sum.cached) + ', ' + cost('cached'),
        '- written: ' + count(sum.written) + ', ' + cost('written')] : []),
      ...(unknown ? ['- not counted: ' + unknown + (unknown > 1 ? ' turns' : ' turn') + ' that ended without a figure'] : []),
      ...(sum.turns ? ['', 'None of this is billed, the subscription is a flat price. The amounts are what the same tokens would cost through the API, '
        + 'at the public prices of ' + pricesReadOn + ' per million tokens:',
        ...models.map((model) => {
          const price = prices.get(model);
          return '- ' + model + ': ' + (price ? '$' + price.fresh + ' read, $' + price.cached + ' read again, $' + price.written + ' written' : 'price unknown, left out of the amounts');
        })] : []),
      ...(quota ? ['', 'Codex subscription: ' + quota.usedPercent + ' % of the ' + (quota.weekly ? 'weekly ' : '') + 'quota was used at ' + clock(quota.at) + ', Neon and your own use together.'
        + (quota.resetsAt === undefined ? '' : ' It starts again on ' + dayLabel(quota.resetsAt) + ' at ' + clock(quota.resetsAt) + '.')] : []),
      ...(shares ? [
        '- while an agent of Neon worked: about ' + shares.neon + ' %',
        '- the rest of the time, your own use and any trial of Neon outside its requests: about ' + shares.others + ' %',
        ...(shares.earlier ? ['- not split, before the first measure on ' + dayLabel(shares.earlier.until) + ' at ' + clock(shares.earlier.until)
          + ': ' + shares.earlier.usedPercent + ' %'] : []),
      ] : []),
      ...(sum.turns ? ['', 'By request:', ...table(today, (turn) => turn.request), '', 'By agent:', ...table(today, ({ role }) => (personas[role] ?? role) + ' (' + role + ')')] : []),
      '', 'The last seven days:',
      ...Array.from({ length: 7 }, (_, index) => {
        const past = turns.filter(inDay(-index)).reduce(add, none());
        return '- ' + dayLabel(within(-index).from) + ': ' + (past.turns ? count(total(past)) + ' tokens, ' + past.turns + (past.turns > 1 ? ' turns' : ' turn') + ', ' + about(past.dollars) : 'nothing');
      }),
    ].join('\n'),
  };
}

/** The day before `now`, or the one asked for as `YYYY-MM-DD`: a moment inside it. */
export function usageDay(now: number, day?: string): number {
  if (day === undefined) return dayStart(now, -1);
  const [, year, month, date] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) ?? [];
  const at = new Date(Number(year), Number(month) - 1, Number(date)).getTime();
  if (year === undefined || dayLabel(at) !== day) throw new Error('--day must be a date, YYYY-MM-DD');
  return at;
}
