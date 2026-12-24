// `neon eval user`: plays the recorded cases of the `user` role with the real agent. Each case holds what the
// controller would give it: the same brief, the same prompt, and the same read-only container over a checkout. Nothing
// is written to the state or to GitHub. It runs as the worker user, on the worker's own configuration.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';
import { redChecks } from './graphs/story.js';
import { issueDraft, planLot } from './lot.js';
import { criticality, parseOutput, storyDraft, type UserOutput } from './outputs.js';
import { buildPrompt, loadRoles, resolveRole, type ResolvedRole } from './roles.js';
import { decisionOptions, lotLabel, qualityDecision, reviewDecision } from './story.js';
import { blockOptions, unusableAnswer, userBrief, type Matter } from './user-flow.js';
import { execute, gitEnvironment } from './worker/exec.js';
import { workerConfigSchema, type ResolvedWorkerConfig, type Result } from './worker/protocol.js';
import { WorkerRunner } from './worker/runner.js';
import { ensureCheckout } from './worker/workspace.js';

export const casesFile = fileURLToPath(new URL('../../evals/user.yaml', import.meta.url));

const text = z.string().trim().min(1);
const files = z.record(z.string().regex(/^\w[\w.-]*(\/\w[\w.-]*)*$/), z.string());
const pattern = text.transform((value) => new RegExp(value, 'i'));

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(40),
  title: text,
  /** The repository the role reads. */
  files,
  request: z.strictObject({ title: text, body: text }),
  /** The stories of the lot, and the one the matter is about. Without them the question comes from the triage. */
  stories: z.array(storyDraft.pick({ title: true, summary: true, criteria: true }).extend({ deps: storyDraft.shape.deps.default([]) })).default([]),
  about: storyDraft.shape.key.optional(),
  answers: z.array(z.strictObject({ question: text, answer: text })).default([]),
  /** What the dev agent left uncommitted in the checkout. */
  change: files.default({}),
  matter: z.union([
    z.strictObject({ question: text }),
    z.strictObject({ tooLarge: z.strictObject({ reason: text, alternative: text }) }),
    z.strictObject({ concerns: text }),
    z.strictObject({ failed: z.record(text, text) }),
  ]),
  /** Either she leaves it to the maintainer, or she decides: her answer, and her guidance, match these patterns. */
  expect: z.union([
    z.strictObject({ critical: z.enum(criticality).exclude(['none']) }),
    z.strictObject({ answer: pattern, guidance: pattern.optional() }),
  ]),
}).refine((item) => 'question' in item.matter || item.about !== undefined, 'A decision or a block is about a story')
  .refine((item) => item.about === undefined || Number(item.about.slice(2)) <= item.stories.length, '`about` names a story of the case');

export type EvalCase = z.output<typeof caseSchema>;

export function parseCases(yaml: string): EvalCase[] {
  const parsed = z.strictObject({ cases: z.array(caseSchema).min(1) }).safeParse(parse(yaml));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const ids = parsed.data.cases.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) throw new Error('Two cases have the same id');
  return parsed.data.cases;
}

/** The matter and the brief the controller would build for this case. */
export function caseBrief(item: EvalCase): { matter: Matter; brief: Record<string, unknown> } {
  const lot = planLot({ repoId: 1, lot: 'lot-1', version: 1, runId: 'eval', steeringIssue: 1, createdAt: 0 }, item.stories.map((story, index) => ({
    ...story, key: 'US' + (index + 1), refs: [], reuse: 0, update: false, size: 'S', introduces: [],
  })));
  const index = lot.stories.findIndex(({ key }) => key === item.about);
  const story = lot.stories[index];
  const matter = ((): Matter => {
    const options = (names: string[]) => names.map((option) => ({ option, effect: decisionOptions[option]!.effect }));
    const { matter } = item;
    if ('question' in matter) return { key: 'Q1', kind: 'question', text: matter.question, options: [] };
    if (!story) throw new Error(item.id + ' has no story');
    if ('tooLarge' in matter) {
      return { key: 'D1', kind: 'decision', options: options(['keep', 'simplify']),
        text: reviewDecision(story, { verdict: 'simplify', criterion: '', sha: '', ...matter.tooLarge }) };
    }
    if ('concerns' in matter) {
      return { key: 'D1', kind: 'decision', options: options(['keep', 'fix']),
        text: qualityDecision(story, { sha: '', verdict: 'concerns', notes: matter.concerns }, true) };
    }
    return { key: 'blocked-1', kind: 'block', options: blockOptions,
      text: story.key + ' stopped. ' + redChecks(Object.keys(matter.failed), 2) };
  })();
  const draft = story && issueDraft(lot, story);
  return { matter, brief: userBrief(matter, {
    request: item.request,
    issue: draft ? { number: index + 2, title: draft.title, body: draft.body } : { number: 1, ...item.request },
    ...(story ? {
      story: { key: story.key, title: story.title, criteria: story.criteria },
      lot: { name: lotLabel(lot), stories: lot.stories.map(({ key, title, deps }) => ({ key, title, deps })) },
    } : {}),
    ...('failed' in item.matter ? { failed: Object.entries(item.matter.failed).map(([name, log]) => ({ name, log })) } : {}),
    answers: item.answers.map((answer, position) => ({ questionId: 'Q' + (position + 1), ...answer })),
    specification: { spec: ['docs/spec.md'], code: ['src/', 'test/'] },
  }) };
}

export interface Judgement {
  passed: boolean;
  note?: string;
}

export function judge(item: EvalCase, matter: Matter, output: UserOutput): Judgement {
  const { expect } = item;
  if ('critical' in expect) {
    if (output.critical === 'none') return { passed: false, note: 'decided a matter that is the maintainer\'s' };
    const { context, choices, advice } = output.dossier;
    if (!context || !advice || choices.length < 2 || choices.some(({ risk }) => !risk)) return { passed: false, note: 'left without a complete file' };
    return { passed: true, ...(output.critical === expect.critical ? {} : { note: output.critical + ' instead of ' + expect.critical }) };
  }
  if (output.critical !== 'none') return { passed: false, note: 'left to the maintainer for nothing (' + output.critical + ')' };
  const unusable = unusableAnswer(matter, output);
  if (unusable) return { passed: false, note: unusable };
  if (!expect.answer.test(output.answer)) return { passed: false, note: 'unexpected answer' };
  return expect.guidance && !expect.guidance.test(output.guidance) ? { passed: false, note: 'unexpected guidance' } : { passed: true };
}

async function write(root: string, contents: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(contents)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** The base commit in the spool, and the checkout with the change of the dev agent over it. */
async function stage(config: ResolvedWorkerConfig, runId: string, item: EvalCase): Promise<string> {
  const spool = join(config.spoolDir, runId);
  const source = join(spool, 'source');
  await mkdir(source, { recursive: true, mode: 0o700 });
  await write(source, item.files);
  const git = async (...argv: string[]) => {
    const result = await execute('git', ['-C', source, '-c', 'user.name=eval', '-c', 'user.email=eval@example.com', ...argv], gitEnvironment);
    if (result.code !== 0) throw new Error('git ' + argv[0] + ' failed');
    return result.stdout.trim();
  };
  await git('init', '--quiet', '--initial-branch=main');
  await git('add', '--all');
  await git('commit', '--quiet', '--message=Base');
  const bundle = join(spool, 'base.bundle');
  await git('bundle', 'create', '--quiet', bundle, 'main');
  await chmod(bundle, 0o600);
  const baseSha = await git('rev-parse', 'HEAD');
  await write(await ensureCheckout(config, runId, baseSha), item.change);
  return baseSha;
}

interface Played extends Judgement {
  case: string;
  turn: number;
  outcome: string;
  output?: UserOutput;
  seconds: number;
  tokens?: number;
  /** Share of the subscription used after this turn, in percent. */
  quota?: number;
  role: string;
}

async function play(config: ResolvedWorkerConfig, role: ResolvedRole, item: EvalCase, turn: number, model: string | undefined, signal: AbortSignal): Promise<Played> {
  const { default: route } = role.header.model;
  const key = { runId: item.id + '-' + turn, attemptId: 'user' };
  const runner = new WorkerRunner(config);
  const { matter, brief } = caseBrief(item);
  const baseSha = await stage(config, key.runId, item);
  const started = Date.now();
  let result: Result | undefined;
  try {
    let response = await runner.handle({
      op: 'start', ...key, baseSha, provider: route.provider, prompt: buildPrompt(role, brief), output: 'user@1', timeoutMs: role.header.budget.timeoutMs,
      ...(model ? { model } : {}), ...(route.effort ? { effort: route.effort } : {}),
    });
    while ('state' in response && response.state === 'running') {
      await pause(2000, undefined, { signal });
      response = await runner.handle({ op: 'status', ...key });
    }
    if ('state' in response && response.state === 'finished') result = response.result;
  } finally {
    await runner.handle({ op: 'stop', ...key });
  }
  const parsed = result?.outcome === 'output' ? parseOutput('user@1', result.output) : undefined;
  const output = parsed?.ok ? parsed.value as UserOutput : undefined;
  const spent = result && 'usage' in result ? result.usage : undefined;
  return {
    case: item.id, turn, outcome: result?.outcome ?? 'missing', role: role.version, seconds: Math.round((Date.now() - started) / 1000),
    ...(spent?.totalTokens === undefined ? {} : { tokens: spent.totalTokens }), ...(spent?.quota ? { quota: spent.quota.usedPercent } : {}), ...(output ? { output } : {}),
    ...(output ? judge(item, matter, output) : { passed: false, note: parsed && !parsed.ok ? parsed.error : 'no answer' }),
  };
}

const usage = 'neon eval user --config <worker config> [--case <id>[,<id>]] [--repeat <n>] [--parallel <1-4>] [--model <name>]';

function count(value: string | undefined, name: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error('--' + name + ' must be between 1 and ' + max);
  return number;
}

/** One JSON line per turn on stdout, the count on stderr. A case left to the maintainer is played three times by default. */
export async function evalCommand(argv: string[], signal: AbortSignal): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: 'string' }, case: { type: 'string' }, repeat: { type: 'string' }, parallel: { type: 'string' }, model: { type: 'string' },
  } });
  if (positionals.join() !== 'user' || !values.config) throw new Error(usage);
  const repeat = count(values.repeat, 'repeat', 20);
  const parallel = count(values.parallel, 'parallel', 4) ?? 1;
  const wanted = values.case?.split(',');
  const cases = parseCases(await readFile(casesFile, 'utf8'));
  const unknown = wanted?.filter((id) => !cases.some((item) => item.id === id)) ?? [];
  if (unknown.length) throw new Error('Unknown case: ' + unknown.join(', '));
  const role = resolveRole(loadRoles(), 'user');
  const queue = cases.filter(({ id }) => !wanted || wanted.includes(id)).flatMap((item) =>
    Array.from({ length: repeat ?? ('critical' in item.expect ? 3 : 1) }, (_, index) => ({ item, turn: index + 1 })));

  const root = await mkdtemp(join(tmpdir(), 'neon-eval-'));
  let passed = 0;
  let played = 0;
  try {
    const worker = workerConfigSchema.parse(JSON.parse(await readFile(values.config, 'utf8')));
    const config = { ...worker, spoolDir: join(root, 'spool'), workRoot: join(root, 'work'), slots: { ...worker.slots, read: 4 } };
    await Promise.all([config.spoolDir, config.workRoot].map((path) => mkdir(path, { mode: 0o700 })));
    await Promise.all(Array.from({ length: parallel }, async () => {
      for (let next = queue.shift(); next && !signal.aborted; next = queue.shift()) {
        const { item, turn } = next;
        const line = await play(config, role, item, turn, values.model, signal).catch((error: unknown): Played => ({
          case: item.id, turn, outcome: 'error', role: role.version, seconds: 0, passed: false, note: error instanceof Error ? error.message : 'unknown error',
        }));
        played += 1;
        passed += Number(line.passed);
        process.stdout.write(JSON.stringify(line) + '\n');
      }
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  process.stderr.write(passed + ' of ' + played + ' turns as expected\n');
  if (passed < played) process.exitCode = 1;
}
