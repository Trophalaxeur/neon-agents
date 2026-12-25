import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { requestApps, startApps } from './apps/index.js';
import { GitCandidateWork } from './candidate.js';
import { loadControlConfig, type ControlConfig } from './config.js';
import { evalCommand } from './evals.js';
import { Github, type GitHubPort } from './github.js';
import { SimulatedAccount, SimulatedGithub } from './github-sim.js';
import { maxShots, maxVisits } from './look.js';
import { runProvider } from './providers/index.js';
import { searchModes } from './research.js';
import { alertsFrom } from './alerts.js';
import { adminCommand, traceCommand } from './ops.js';
import { repositoriesOf } from './projects.js';
import { simCommand } from './sim/cli.js';
import { State } from './state.js';
import { requestWorker, startWorker } from './worker/index.js';
import { outputId, picturePath } from './worker/protocol.js';
import { Controller } from './workflow.js';

function log(event: string, fields: Record<string, unknown> = {}) {
  process.stderr.write(JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
}

function signalHandler(): AbortController {
  const stop = new AbortController();
  const terminate = () => stop.abort();
  process.once('SIGINT', terminate);
  process.once('SIGTERM', terminate);
  return stop;
}

const providerInput = z.strictObject({
  provider: z.enum(['codex', 'claude']),
  prompt: z.string().min(1).max(128_000),
  cwd: z.string().min(1).max(256),
  resumeId: z.string().max(512).optional(),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
  effort: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
  output: outputId.optional(),
  search: z.enum(searchModes).optional(),
  pictures: z.array(picturePath).max(maxVisits * maxShots).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/** A read-only role writes its result to the separate `/out` mount: its output exceeds the log cap. */
const readResultPath = '/out/result.json';

async function provider(): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 256_000) throw new Error('Provider request too large');
    chunks.push(bytes);
  }
  const input = providerInput.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const result = await runProvider(input);
  if (input.output) writeFileSync(readResultPath, JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
  else stdout.write(JSON.stringify(result) + '\n');
}

function githubPort(cfg: ControlConfig): GitHubPort {
  if (cfg.mode !== 'live') {
    if (!cfg.simPath) throw new Error('sim and hybrid modes require simPath');
    // One repository, or one directory per repository of an account, where Neon may create others.
    return existsSync(join(cfg.simPath, 'github.db')) ? new SimulatedGithub(cfg.simPath) : new SimulatedAccount(cfg.simPath);
  }
  if (cfg.appId === undefined || cfg.installationId === undefined || cfg.privateKeyPath === undefined) {
    throw new Error('live mode requires a GitHub App');
  }
  return new Github({
    appId: cfg.appId, installationId: cfg.installationId, privateKey: readFileSync(cfg.privateKeyPath, 'utf8'),
  });
}

async function main(): Promise<void> {
  process.umask(0o027);
  const mode = process.argv[2];
  if (mode === 'provider' && process.argv.length === 3) return provider();
  if (mode === 'sim') return simCommand(process.argv.slice(3));
  if (mode === 'trace') return traceCommand(process.argv.slice(3));
  if (mode === 'admin') return adminCommand(process.argv.slice(3));
  if (mode === 'eval') return evalCommand(process.argv.slice(3), signalHandler().signal);
  const { values } = parseArgs({
    args: process.argv.slice(3), options: { config: { type: 'string' }, once: { type: 'boolean' } },
  });
  if (!values.config) throw new Error('A configuration path is required');

  if ((mode === 'worker' || mode === 'apps') && !values.once) {
    const stop = signalHandler();
    const config: unknown = JSON.parse(readFileSync(values.config, 'utf8'));
    const server = await (mode === 'worker' ? startWorker(config) : startApps(config));
    log(mode + '_listening');
    stop.signal.addEventListener('abort', () => server.close(), { once: true });
    if (stop.signal.aborted) server.close();
    return;
  }
  if (mode !== 'control') throw new Error('Expected control, worker, apps, provider, sim, trace, admin or eval');
  const cfg = loadControlConfig(values.config);
  const gh = githubPort(cfg);
  const state = new State(cfg.statePath);
  const stop = signalHandler();
  const { apps } = cfg;
  // A stop interrupts the waits of background preparations; their threads resume after the restart.
  const controller = new Controller(cfg, state, gh, (request) => requestWorker(cfg.workerSocket, request),
    new GitCandidateWork(gh, cfg.workspacePath, cfg.spoolPath, cfg.apps?.spoolPath), log, Date.now, alertsFrom(cfg.alerts, log),
    {
      pause: (ms) => pause(ms, undefined, { signal: stop.signal }),
      ...(apps ? { apps: (request) => requestApps(apps.socket, request) } : {}),
    });
  log('controller_started', { mode: cfg.mode, repos: repositoriesOf(cfg, state).map((project) => ({ id: project.id, publish: project.publish })) });
  try {
    do {
      try {
        await controller.tick();
        log('controller_tick');
      } catch (error) {
        log('controller_tick_failed', { type: error instanceof Error ? error.name : 'unknown' });
        if (values.once) throw error;
      }
      if (!values.once && !stop.signal.aborted) {
        await pause(cfg.pollMs, undefined, { signal: stop.signal }).catch(() => undefined);
      }
    } while (!values.once && !stop.signal.aborted);
  } finally {
    await controller.settle().catch(() => undefined);
    state.close();
  }
}

const operatorCommand = ['sim', 'trace', 'admin', 'eval'].includes(process.argv[2] ?? '');

main().catch((error: unknown) => {
  // Operator commands run interactively on the host: their message is for the operator.
  if (operatorCommand && error instanceof Error) process.stderr.write(error.message + '\n');
  // Subprocess failures and configuration can contain private paths or input. Keep the
  // public journal to normalized diagnostics and leave raw output with its owner.
  log('neon_exit', { type: error instanceof Error ? error.name : 'unknown' });
  process.exitCode = 1;
});
