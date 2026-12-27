// `neon eval <suite>`: plays recorded cases with the real agent, as the worker user, on the worker's own configuration.
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { PlayContext, Suite } from './bench.js';
import { intakeSuite, specSuite } from './desk-cases.js';
import { devRealSuite, devSuite } from './dev-cases.js';
import { judgeSuite } from './judge.js';
import { lookSuite } from './look-cases.js';
import { plannerSuite, proportionalitySuite } from './plan-cases.js';
import { qaRealSuite, qaSuite } from './qa-cases.js';
import { reportSuite } from './report-cases.js';
import { researchSuite, triageSuite } from './research-cases.js';
import { userSuite } from './user-cases.js';
import { workerConfigSchema } from './worker/protocol.js';
import { WorkerRunner } from './worker/runner.js';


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
  effort?: string;
}

/** One JSON line per turn on stdout, the count on stderr. */
async function run<Item extends { id: string }>(suite: Suite<Item>, options: Options, signal: AbortSignal): Promise<void> {
  const wanted = options.case?.split(',');
  const cases = suite.parse(await readFile(casesOf(suite), 'utf8'));
  const unknown = wanted?.filter((id) => !cases.some((item) => item.id === id)) ?? [];
  if (unknown.length) throw new Error('Unknown case: ' + unknown.join(', '));
  const queue = cases.filter(({ id }) => !wanted || wanted.includes(id)).flatMap((item) =>
    Array.from({ length: options.repeat ?? suite.repeat(item) }, (_, index) => ({ item, turn: index + 1 })));

  const root = await mkdtemp(join(tmpdir(), 'neon-eval-'));
  // Two commands may run side by side: their containers are named after the run.
  const batch = randomBytes(3).toString('hex');
  let passed = 0;
  let played = 0;
  try {
    const worker = workerConfigSchema.parse(JSON.parse(await readFile(options.config, 'utf8')));
    const config = { ...worker, spoolDir: join(root, 'spool'), workRoot: join(root, 'work'), slots: { write: 4, read: 4, check: 4 }, verifyTimeoutMs: suite.verifyTimeoutMs ?? worker.verifyTimeoutMs };
    await Promise.all([config.spoolDir, config.workRoot].map((path) => mkdir(path, { mode: 0o700 })));
    await Promise.all(Array.from({ length: options.parallel }, async () => {
      for (let next = queue.shift(); next && !signal.aborted; next = queue.shift()) {
        const { item, turn } = next;
        const context: PlayContext = {
          config, runner: new WorkerRunner(config), runId: [item.id, turn, batch].join('-'), signal, seconds: 0, tokens: 0, dollars: 0, judging: 0, routes: [],
          ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}),
        };
        const line = await suite.play(context, item).catch((error: unknown) => ({ passed: false, note: error instanceof Error ? error.message : 'unknown error' }));
        played += 1;
        passed += Number(line.passed);
        const { seconds, tokens, dollars, judging, quota } = context;
        process.stdout.write(JSON.stringify({
          case: item.id, turn, routes: [...new Set(context.routes)], seconds: Math.round(seconds), tokens, dollars: Number(dollars.toFixed(4)), ...(judging ? { judging } : {}),
          ...(quota === undefined ? {} : { quota }), ...line,
        }) + '\n');
      }
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  process.stderr.write(passed + ' of ' + played + ' turns as expected\n');
  if (passed < played) process.exitCode = 1;
}

const playing = <Item extends { id: string }>(suite: Suite<Item>) => (options: Options, signal: AbortSignal) => run(suite, options, signal);
const suites = new Map([
  ['intake', playing(intakeSuite)], ['spec', playing(specSuite)], ['triage', playing(triageSuite)], ['research', playing(researchSuite)],
  ['planner', playing(plannerSuite)], ['proportionality', playing(proportionalitySuite)], ['dev', playing(devSuite)], ['dev-real', playing(devRealSuite)], ['qa', playing(qaSuite)], ['qa-real', playing(qaRealSuite)],
  ['look', playing(lookSuite)], ['user', playing(userSuite)], ['report', playing(reportSuite)], ['judge', playing(judgeSuite)],
]);
const usage = 'neon eval <' + [...suites.keys()].join('|') + '> --config <worker config> [--case <id>[,<id>]] [--repeat <n>] [--parallel <1-4>] [--model <name>] [--effort <name>]';

export async function evalCommand(argv: string[], signal: AbortSignal): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: 'string' }, case: { type: 'string' }, repeat: { type: 'string' }, parallel: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
  } });
  const { config, repeat, parallel, ...rest } = values;
  if (!config) throw new Error(usage);
  const options: Options = { ...rest, config, parallel: count(parallel, 'parallel', 4) ?? 1 };
  const repeated = count(repeat, 'repeat', 20);
  if (repeated) options.repeat = repeated;
  const play = positionals.length === 1 ? suites.get(positionals[0]!) : undefined;
  if (!play) throw new Error(usage);
  return play(options, signal);
}
