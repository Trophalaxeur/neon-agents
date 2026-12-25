// What the recorded cases of every role share: a repository made up for the case, and turns of the real agent in the
// container the controller would use. Nothing is written to the state or to GitHub.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import type { App } from './look.js';
import { isReadOutput, parseOutput } from './outputs.js';
import type { Searched } from './research.js';
import { buildPrompt, loadRoles, resolveRole, type TeamMeans } from './roles.js';
import { execute, gitEnvironment } from './worker/exec.js';
import type { ResolvedWorkerConfig, Result } from './worker/protocol.js';
import { WorkerRunner } from './worker/runner.js';
import { ensureCheckout } from './worker/workspace.js';

export const text = z.string().trim().min(1);
export const files = z.record(z.string().regex(/^\w[\w.-]*(\/\w[\w.-]*)*$/), z.string());
export const caseId = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(40);

export function readCases<Item extends z.ZodType<{ id: string }>>(item: Item, yaml: string): z.output<Item>[] {
  const parsed = z.strictObject({ cases: z.array(item).min(1) }).safeParse(parse(yaml));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const ids = parsed.data.cases.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) throw new Error('Two cases have the same id');
  return parsed.data.cases;
}

export interface Judgement {
  passed: boolean;
  note?: string;
}

/** One case, once. The turns add up what they cost. */
export interface PlayContext {
  config: ResolvedWorkerConfig;
  runner: WorkerRunner;
  runId: string;
  model?: string;
  signal: AbortSignal;
  tokens: number;
  /** Share of the subscription used after the last turn, in percent. */
  quota?: number;
}

export type Play<Item> = (context: PlayContext, item: Item) => Promise<Judgement & { output: unknown }>;

export interface Suite<Item extends { id: string }> {
  /** In `evals/`. */
  file: string;
  roles: string[];
  parse(yaml: string): Item[];
  repeat(item: Item): number;
  play: Play<Item>;
}

async function write(root: string, contents: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(contents)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** The base commit in the spool, the checkout with the change of the dev agent over it, and the candidate made of both. */
export async function stage({ config, runId }: PlayContext, base: Record<string, string>, change: Record<string, string>): Promise<{ baseSha: string; candidateSha: string }> {
  const spool = join(config.spoolDir, runId);
  const source = join(spool, 'source');
  await mkdir(source, { recursive: true, mode: 0o700 });
  const git = async (...argv: string[]) => {
    const result = await execute('git', ['-C', source, '-c', 'user.name=eval', '-c', 'user.email=eval@example.com', ...argv], gitEnvironment);
    if (result.code !== 0) throw new Error('git ' + argv[0] + ' failed');
    return result.stdout.trim();
  };
  const commit = async (contents: Record<string, string>, message: string) => {
    await write(source, contents);
    await git('add', '--all');
    await git('commit', '--quiet', '--allow-empty', '--message=' + message);
    return git('rev-parse', 'HEAD');
  };
  await git('init', '--quiet', '--initial-branch=main');
  const baseSha = await commit(base, 'Base');
  const [bundle, archive] = [join(spool, 'base.bundle'), join(spool, 'candidate.tar')];
  await git('bundle', 'create', '--quiet', bundle, 'main');
  await write(await ensureCheckout(config, runId, baseSha), change);
  const candidateSha = await commit(change, 'Change');
  await git('archive', '--output=' + archive, 'HEAD');
  await Promise.all([bundle, archive].map((path) => chmod(path, 0o600)));
  return { baseSha, candidateSha };
}

/** What the controller gives the roles that judge the change of a case. */
export function changeBrief({ story: { summary, ...story }, change, app }: {
  story: { title: string; summary: string; criteria: string[] }; change: Record<string, string>; app?: App | undefined;
}, { baseSha, candidateSha }: { baseSha: string; candidateSha: string }): Record<string, unknown> {
  return {
    story: { key: 'US1', issue: 1, size: 'S', refs: ['docs/spec.md'], ...story, text: summary },
    base: baseSha, specification: { spec: ['docs/spec.md'], code: ['src/', 'public/'] }, answers: [], candidate: candidateSha,
    changes: Object.entries(change).map(([path, content]) => ({ path, lines: content.split('\n').length, removed: 0 })), ...(app ? { app } : {}),
  };
}

type Unkeyed<T> = T extends { runId: string; attemptId: string } ? Omit<T, 'runId' | 'attemptId'> : never;
type Request = Unkeyed<Extract<Parameters<WorkerRunner['handle']>[0], { op: 'start' | 'playStart' }>>;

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

/** One turn of a role on its own route, and its validated answer. */
export async function agentTurn(context: PlayContext, name: string, attemptId: string, baseSha: string, brief: Record<string, unknown>, more: {
  pictures?: string; means?: TeamMeans;
  /** Why the controller would refuse the answer. */
  refuse?(answer: unknown, searched?: Searched): string | undefined;
} = {}): Promise<unknown> {
  const role = resolveRole(loadRoles(), name);
  const { model: { default: route }, output, budget } = role.header;
  if (!isReadOutput(output)) throw new Error(name + ' writes in the repository: it has no answer to judge');
  const { model } = context;
  const result = await settled(context, attemptId, {
    op: 'start', baseSha, provider: route.provider, prompt: buildPrompt(role, brief, more.means), output, timeoutMs: budget.timeoutMs,
    ...(more.pictures ? { pictures: more.pictures } : {}), ...(role.header.search ? { search: 'live' as const } : {}),
    ...(model ? { model } : {}), ...(route.effort ? { effort: route.effort } : {}),
  });
  const usage = 'usage' in result ? result.usage : undefined;
  context.tokens += usage?.totalTokens ?? 0;
  if (usage?.quota) context.quota = usage.quota.usedPercent;
  if (result.outcome !== 'output') throw new Error(attemptId + ': ' + result.outcome);
  const parsed = parseOutput(output, result.output);
  if (!parsed.ok) throw new Error(attemptId + ': ' + parsed.error);
  const refused = more.refuse?.(parsed.value, 'searched' in result ? result.searched : undefined);
  if (refused) throw new Error(attemptId + ': ' + refused);
  return parsed.value;
}
