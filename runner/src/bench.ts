// What the recorded cases of every role share: a repository made up for the case, and turns of the real agent in the
// container the controller would use. Nothing is written to the state or to GitHub.
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { changeStats, type ChangeStat } from './candidate.js';
import type { App } from './look.js';
import { isReadOutput, parseOutput } from './outputs.js';
import type { Searched } from './research.js';
import { buildPrompt, loadRoles, resolveRole, type ResolvedRole, type TeamMeans } from './roles.js';
import { selectRoute, type RouteFacts } from './routing.js';
import { dollarsOf } from './usage.js';
import { execute, gitEnvironment } from './worker/exec.js';
import { sha, type Change, type ResolvedWorkerConfig, type Result } from './worker/protocol.js';
import { WorkerRunner } from './worker/runner.js';
import { ensureCheckout } from './worker/workspace.js';

export const text = z.string().trim().min(1);
export const pattern = text.transform((value) => new RegExp(value, 'i'));
export const files = z.record(z.string().regex(/^\w[\w.-]*(\/\w[\w.-]*)*$/), z.string());
/** A public repository as it was at one commit, `folder` standing for its root. What is in it reaches the provider. */
export const origin = z.strictObject({ url: z.url({ protocol: /^https$/ }), commit: sha, folder: z.string().regex(/^\w[\w.-]*(\/\w[\w.-]*)*$/) });
export type Origin = z.output<typeof origin>;
export type Base = Record<string, string> | Origin;
const isOrigin = (base: Base): base is Origin => origin.safeParse(base).success;
export const caseId = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(40);

export function readCases<Item extends z.ZodType<{ id: string }>>(item: Item, yaml: string): z.output<Item>[] {
  const parsed = z.strictObject({ cases: z.array(item).min(1) }).safeParse(parse(yaml, { merge: true }));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const ids = parsed.data.cases.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) throw new Error('Two cases have the same id');
  return parsed.data.cases;
}

export interface Judgement {
  passed: boolean;
  note?: string;
}

/** One case, once. The turns of the roles under test add up what they cost; those of the judge are apart. */
export interface PlayContext {
  config: ResolvedWorkerConfig;
  runner: WorkerRunner;
  runId: string;
  /** Replace the route of the roles under test. */
  model?: string;
  effort?: string;
  signal: AbortSignal;
  seconds: number;
  tokens: number;
  /** At the public API prices. */
  dollars: number;
  /** Tokens of the judge. */
  judging: number;
  /** `<role>@<version> <model> <effort>` of each turn. */
  routes: string[];
  /** Share of the subscription used after the last turn, in percent. */
  quota?: number;
}

export type Play<Item> = (context: PlayContext, item: Item) => Promise<Judgement & { output: unknown }>;

export interface Suite<Item extends { id: string }> {
  /** In `evals/`. */
  file: string;
  parse(yaml: string): Item[];
  repeat(item: Item): number;
  /** Time a check may take, when the one of the worker is too short. */
  verifyTimeoutMs?: number;
  play: Play<Item>;
}

async function write(root: string, contents: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(contents)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** The repository of a case, and the commits made of it. */
function repository({ config, runId }: PlayContext) {
  const spool = join(config.spoolDir, runId);
  const source = join(spool, 'source');
  const git = async (...argv: string[]) => {
    const result = await execute('git', ['-C', source, '-c', 'user.name=eval', '-c', 'user.email=eval@example.com', ...argv], gitEnvironment, 60_000);
    if (result.code !== 0) throw new Error('git ' + argv[0] + ' failed');
    return result.stdout.trim();
  };
  const commit = async (message: string) => {
    await git('add', '--all');
    await git('commit', '--quiet', '--allow-empty', '--message=' + message);
    return git('rev-parse', 'HEAD');
  };
  /** The current commit becomes the candidate the checks and the browser run on. */
  const offer = async () => {
    const archive = join(spool, 'candidate.tar');
    await git('archive', '--output=' + archive, 'HEAD');
    await chmod(archive, 0o600);
  };
  const changesOf = async (from: string, to: string) => changeStats(await git('diff', '--numstat', '--no-renames', '-z', from, to));
  return { spool, source, git, commit, offer, changesOf };
}

/** Files laid over the base, a patch of it or, in a real repository, the commit that holds the change. */
export type Changed = Record<string, string> | { patch: string } | { commit: string };

/** No case has a file of that name. */
const isPatch = (change: Changed): change is { patch: string } => 'patch' in change;
const isCommit = (change: Changed): change is { commit: string } => 'commit' in change;

export interface Staged {
  baseSha: string;
  candidateSha: string;
  changes: ChangeStat[];
}

/** The base commit in the spool, the checkout with the change of the dev agent over it, and the candidate made of both. */
export async function stage(context: PlayContext, base: Base, change: Changed): Promise<Staged> {
  const { spool, source, git, commit, offer, changesOf } = repository(context);
  await mkdir(source, { recursive: true, mode: 0o700 });
  await git('init', '--quiet', '--initial-branch=main');
  if (isOrigin(base)) {
    // The commit alone: what came after it stays out of the repository of the case.
    await git('fetch', '--quiet', '--depth=1', base.url, base.commit);
    await git('read-tree', 'FETCH_HEAD:' + base.folder);
    await git('checkout-index', '--all');
    await write(source, { '.gitignore': 'node_modules/\ndist/\n' });
  } else await write(source, base);
  const baseSha = await commit('Base');
  const bundle = join(spool, 'base.bundle');
  await git('bundle', 'create', '--quiet', bundle, 'main');
  await chmod(bundle, 0o600);
  const patch = join(spool, 'change.patch');
  if (isPatch(change)) await writeFile(patch, change.patch);
  if (isCommit(change)) {
    if (!isOrigin(base)) throw new Error('Only a real repository has commits');
    await git('fetch', '--quiet', '--depth=1', base.url, change.commit);
    await git('diff', '--no-renames', '--output=' + patch, base.commit + ':' + base.folder, 'FETCH_HEAD:' + base.folder);
  }
  for (const root of [await ensureCheckout(context.config, context.runId, baseSha), source]) {
    if (isPatch(change) || isCommit(change)) await git('-C', root, 'apply', patch);
    else await write(root, change);
  }
  const candidateSha = await commit('Change');
  await offer();
  return { baseSha, candidateSha, changes: await changesOf(baseSha, candidateSha) };
}

/** Makes the candidate again, from what a writing role left in the checkout and the files laid over it. `changes` and `patch` are its own. */
export async function restage(context: PlayContext, baseSha: string, left: Change[], over: Record<string, string>): Promise<{ sha: string; changes: ChangeStat[]; patch: string }> {
  const { spool, source, git, commit, offer, changesOf } = repository(context);
  await git('checkout', '--quiet', '--force', '--detach', baseSha);
  for (const { path, content, mode } of left) {
    if (mode !== '100644' && mode !== '100755') throw new Error(path + ' is not a plain file');
    if (content === null) await rm(join(source, path));
    else {
      await mkdir(dirname(join(source, path)), { recursive: true });
      await writeFile(join(source, path), Buffer.from(content, 'base64'), { mode: mode === '100755' ? 0o755 : 0o644 });
    }
  }
  const own = await commit('Candidate');
  const changes = await changesOf(baseSha, own);
  const patchFile = join(spool, 'candidate.patch');
  await git('diff', '--no-renames', '--output=' + patchFile, baseSha, own);
  await write(source, over);
  const candidateSha = await commit('Over it');
  await offer();
  return { sha: candidateSha, changes, patch: await readFile(patchFile, 'utf8') };
}

/** What the controller gives the roles that judge the change of a case. */
export function changeBrief({ story: { summary, ...story }, app }: {
  story: { title: string; summary: string; criteria: string[] }; app?: App | undefined;
}, { baseSha, candidateSha, changes }: Staged, spec = 'docs/spec.md'): Record<string, unknown> {
  return {
    story: { key: 'US1', issue: 1, size: 'S', refs: [spec], ...story, text: summary },
    base: baseSha, specification: { spec: [spec], code: ['src/', 'public/'] }, answers: [], candidate: candidateSha,
    changes, ...(app ? { app } : {}),
  };
}

type Unkeyed<T> = T extends { runId: string; attemptId: string } ? Omit<T, 'runId' | 'attemptId'> : never;
type Request = Unkeyed<Extract<Parameters<WorkerRunner['handle']>[0], { op: 'start' | 'playStart' | 'checkStart' | 'installStart' }>>;

/** One request to the worker, until its result. */
export async function settled(context: PlayContext, attemptId: string, request: Request): Promise<Result> {
  const { runner, signal } = context;
  const key = { runId: context.runId, attemptId };
  try {
    let response = await runner.handle({ ...request, ...key });
    while ('state' in response && response.state === 'running') {
      await pause(1000, undefined, { signal });
      response = await runner.handle({ op: 'status', ...key });
    }
    if ('state' in response && response.state === 'finished') return response.result;
    throw new Error(attemptId + ' never finished');
  } finally {
    await runner.handle({ op: 'stop', ...key });
  }
}

/** What the lock file of the base installs, for the turns and the checks of a case; undefined when it names no package. */
export async function installed(context: PlayContext): Promise<string | undefined> {
  const result = await settled(context, 'install', { op: 'installStart', before: new Date().toISOString().slice(0, 10) });
  if (result.outcome !== 'packages' || !result.installed) throw new Error('install: ' + ('log' in result ? result.log : result.outcome));
  return result.key;
}

interface TurnOptions {
  pictures?: string;
  packages?: string | undefined;
  means?: TeamMeans;
  /** What the route depends on, besides the role. */
  facts?: Partial<RouteFacts>;
}

/**
 * One turn of a role on its own route. A role given by its name is under test: `--model` and `--effort` replace its route, and
 * its costs count. A role given as it is only serves the case.
 */
export async function roleTurn(context: PlayContext, named: string | ResolvedRole, attemptId: string, baseSha: string, brief: Record<string, unknown>, { pictures, packages, means, facts }: TurnOptions = {}): Promise<Result> {
  const tested = typeof named === 'string';
  const role = tested ? resolveRole(loadRoles(), named) : named;
  const { output, budget, search } = role.header;
  const route = selectRoute(role, { retries: 0, ...facts }, {});
  const [model, effort] = tested ? [context.model ?? route.model, context.effort ?? route.effort] : [route.model, route.effort];
  const started = Date.now();
  const result = await settled(context, attemptId, {
    op: 'start', baseSha, provider: route.provider, prompt: buildPrompt(role, brief, means), timeoutMs: budget.timeoutMs,
    ...(isReadOutput(output) ? { output } : {}), ...(pictures ? { pictures } : {}), ...(packages ? { packages } : {}), ...(search ? { search: 'live' as const } : {}),
    ...(model ? { model } : {}), ...(effort ? { effort } : {}),
  });
  const usage = 'usage' in result ? result.usage : undefined;
  if (usage?.quota) context.quota = usage.quota.usedPercent;
  const used = usage?.model ?? model ?? 'provider-default';
  context.routes.push([role.version, used, effort ?? 'provider-default'].join(' '));
  if (tested) {
    const { inputTokens = 0, cachedInputTokens = 0, outputTokens = 0 } = usage ?? {};
    context.seconds += (Date.now() - started) / 1000;
    context.tokens += usage?.totalTokens ?? 0;
    context.dollars += dollarsOf(used, { fresh: Math.max(0, inputTokens - cachedInputTokens), cached: cachedInputTokens, written: outputTokens });
  } else context.judging += usage?.totalTokens ?? 0;
  return result;
}

/** One turn of a read-only role, and its validated answer. */
export async function agentTurn(context: PlayContext, named: string | ResolvedRole, attemptId: string, baseSha: string, brief: Record<string, unknown>, { refuse, ...options }: TurnOptions & {
  /** Why the controller would refuse the answer. */
  refuse?(answer: unknown, searched?: Searched): string | undefined;
} = {}): Promise<unknown> {
  const { output } = (typeof named === 'string' ? resolveRole(loadRoles(), named) : named).header;
  if (!isReadOutput(output)) throw new Error(attemptId + ' writes in the repository: it has no answer to judge');
  const result = await roleTurn(context, named, attemptId, baseSha, brief, options);
  if (result.outcome !== 'output') throw new Error(attemptId + ': ' + result.outcome);
  const parsed = parseOutput(output, result.output);
  if (!parsed.ok) throw new Error(attemptId + ': ' + parsed.error);
  const refused = refuse?.(parsed.value, 'searched' in result ? result.searched : undefined);
  if (refused) throw new Error(attemptId + ': ' + refused);
  return parsed.value;
}
