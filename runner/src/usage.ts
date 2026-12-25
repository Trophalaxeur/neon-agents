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
}

interface Turn extends Tokens {
  at: number;
  role: string;
  request: string;
  runId?: string;
  attemptId?: string;
}

/** The longest quota window of the subscription, as the provider reported it after a turn. */
interface Quota {
  at: number;
  usedPercent: number;
  weekly: boolean;
  resetsAt?: number;
}

const number = (value: unknown): number => typeof value === 'number' ? value : 0;
const none = (): Tokens => ({ turns: 0, fresh: 0, cached: 0, written: 0 });
const total = (tokens: Tokens): number => tokens.fresh + tokens.cached + tokens.written;

function add(sum: Tokens, turn: Tokens): Tokens {
  return { turns: sum.turns + turn.turns, fresh: sum.fresh + turn.fresh, cached: sum.cached + turn.cached, written: sum.written + turn.written };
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
    turns.push({
      at: event.at, role: attempt?.stage ?? event.stepId ?? 'unknown', turns: 1, runId: event.runId, attemptId: event.attemptId,
      request: (names.get(event.repoId) ?? 'repository ' + event.repoId) + ' #' + event.issueNumber + ' ' + (titles.get(issue) ?? ''),
      fresh: Math.max(0, gained.input - gained.cached), cached: gained.cached, written: gained.output,
    });
    const quota = usage.quota as Record<string, unknown> | undefined;
    if (typeof quota?.usedPercent === 'number') {
      quotas.push({ at: event.at, usedPercent: quota.usedPercent, weekly: quota.windowMinutes === 7 * 24 * 60, ...(typeof quota.resetsAt === 'number' ? { resetsAt: quota.resetsAt } : {}) });
    }
  }
  return { turns, silent, quotas };
}

function table(turns: Turn[], name: (turn: Turn) => string): string[] {
  const rows = new Map<string, Tokens>();
  for (const turn of turns) rows.set(name(turn), add(rows.get(name(turn)) ?? none(), turn));
  return [...rows].sort(([, a], [, b]) => total(b) - total(a))
    .map(([label, sum]) => '- ' + label.trim() + ': ' + count(total(sum)) + ' tokens, ' + sum.turns + (sum.turns > 1 ? ' turns' : ' turn'));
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
  const day = dayLabel(dayStart(at));
  const share = quota ? ', quota at ' + quota.usedPercent + ' %' : '';
  return {
    subject: 'usage of ' + day + ': ' + count(total(sum)) + ' tokens' + share,
    body: [
      sum.turns ? 'Neon used ' + count(total(sum)) + ' tokens on ' + day + ', in ' + sum.turns + (sum.turns > 1 ? ' agent turns.' : ' agent turn.')
        : 'No agent worked on ' + day + '.',
      ...(sum.turns ? ['- read for the first time: ' + count(sum.fresh), '- read again from the cache: ' + count(sum.cached), '- written: ' + count(sum.written)] : []),
      ...(unknown ? ['- not counted: ' + unknown + (unknown > 1 ? ' turns' : ' turn') + ' that ended without a figure'] : []),
      ...(quota ? ['', 'Codex subscription: ' + quota.usedPercent + ' % of the ' + (quota.weekly ? 'weekly ' : '') + 'quota was used at ' + clock(quota.at) + ', your own use included.'
        + (quota.resetsAt === undefined ? '' : ' It starts again on ' + dayLabel(quota.resetsAt) + ' at ' + clock(quota.resetsAt) + '.')] : []),
      ...(sum.turns ? ['', 'By request:', ...table(today, (turn) => turn.request), '', 'By agent:', ...table(today, ({ role }) => (personas[role] ?? role) + ' (' + role + ')')] : []),
      '', 'The last seven days:',
      ...Array.from({ length: 7 }, (_, index) => {
        const past = turns.filter(inDay(-index)).reduce(add, none());
        return '- ' + dayLabel(within(-index).from) + ': ' + (past.turns ? count(total(past)) + ' tokens, ' + past.turns + (past.turns > 1 ? ' turns' : ' turn') : 'nothing');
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
