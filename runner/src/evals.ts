// `neon eval <suite>`: plays recorded cases with the real agent, as the worker user, on the worker's own configuration.
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { PlayContext, Suite } from './bench.js';
import { lookSuite } from './look-cases.js';
import { qaSuite } from './qa-cases.js';
import { loadRoles, resolveRole } from './roles.js';
import { researchSuite, triageSuite } from './research-cases.js';
import { userSuite } from './user-cases.js';
import { workerConfigSchema } from './worker/protocol.js';
import { WorkerRunner } from './worker/runner.js';

const usage = 'neon eval <user|look|qa|triage|research> --config <worker config> [--case <id>[,<id>]] [--repeat <n>] [--parallel <1-4>] [--model <name>]';

export const casesOf = (suite: { file: string }) => fileURLToPath(new URL('../../evals/' + suite.file, import.meta.url));

function count(value: string | undefined, name: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error('--' + name + ' must be between 1 and ' + max);
  return number;
}

interface Options {
  config: string;
  case?: string;
  repeat?: number;
  parallel: number;
  model?: string;
}

/** One JSON line per turn on stdout, the count on stderr. */
async function run<Item extends { id: string }>(suite: Suite<Item>, options: Options, signal: AbortSignal): Promise<void> {
  const wanted = options.case?.split(',');
  const cases = suite.parse(await readFile(casesOf(suite), 'utf8'));
  const unknown = wanted?.filter((id) => !cases.some((item) => item.id === id)) ?? [];
  if (unknown.length) throw new Error('Unknown case: ' + unknown.join(', '));
  const roles = loadRoles();
  const role = suite.roles.map((name) => resolveRole(roles, name).version).join(' ');
  const queue = cases.filter(({ id }) => !wanted || wanted.includes(id)).flatMap((item) =>
    Array.from({ length: options.repeat ?? suite.repeat(item) }, (_, index) => ({ item, turn: index + 1 })));

  const root = await mkdtemp(join(tmpdir(), 'neon-eval-'));
  let passed = 0;
  let played = 0;
  try {
    const worker = workerConfigSchema.parse(JSON.parse(await readFile(options.config, 'utf8')));
    const config = { ...worker, spoolDir: join(root, 'spool'), workRoot: join(root, 'work'), slots: { ...worker.slots, read: 4, check: 4 } };
    await Promise.all([config.spoolDir, config.workRoot].map((path) => mkdir(path, { mode: 0o700 })));
    await Promise.all(Array.from({ length: options.parallel }, async () => {
      for (let next = queue.shift(); next && !signal.aborted; next = queue.shift()) {
        const { item, turn } = next;
        const context: PlayContext = { config, runner: new WorkerRunner(config), runId: item.id + '-' + turn, signal, tokens: 0, ...(options.model ? { model: options.model } : {}) };
        const started = Date.now();
        const line = await suite.play(context, item).catch((error: unknown) => ({ passed: false, note: error instanceof Error ? error.message : 'unknown error' }));
        played += 1;
        passed += Number(line.passed);
        const { tokens, quota } = context;
        process.stdout.write(JSON.stringify({ case: item.id, turn, role, seconds: Math.round((Date.now() - started) / 1000), tokens, ...(quota === undefined ? {} : { quota }), ...line }) + '\n');
      }
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  process.stderr.write(passed + ' of ' + played + ' turns as expected\n');
  if (passed < played) process.exitCode = 1;
}

export async function evalCommand(argv: string[], signal: AbortSignal): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: 'string' }, case: { type: 'string' }, repeat: { type: 'string' }, parallel: { type: 'string' }, model: { type: 'string' },
  } });
  const { config, repeat, parallel, ...rest } = values;
  if (!config) throw new Error(usage);
  const options: Options = { ...rest, config, parallel: count(parallel, 'parallel', 4) ?? 1 };
  const repeated = count(repeat, 'repeat', 20);
  if (repeated) options.repeat = repeated;
  const [suite] = positionals;
  if (positionals.length !== 1) throw new Error(usage);
  if (suite === 'user') return run(userSuite, options, signal);
  if (suite === 'look') return run(lookSuite, options, signal);
  if (suite === 'qa') return run(qaSuite, options, signal);
  if (suite === 'triage') return run(triageSuite, options, signal);
  if (suite === 'research') return run(researchSuite, options, signal);
  throw new Error(usage);
}
