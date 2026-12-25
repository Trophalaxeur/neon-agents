// Keeps the applications of the projects online, one confined container each. A new version first runs beside the one
// online, on fresh data, where a browser plays the visits of its last story. Then it takes the place and the data of the
// former version; if it does not answer there, that version comes back with a copy of the data made before.
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { appSchema, playReport, type App, type PlayReport, type PlayRequest, type Visit } from '../look.js';
import { execute, workerEnvironment } from '../worker/exec.js';
import { checkedPodman, exists, podman, removeContainer, sourceVolumes } from '../worker/podman.js';
import { sha as shaSchema } from '../worker/protocol.js';
import { atomicJSON, isMissing, trustedFile } from '../worker/workspace.js';
import { appName, deploymentSchema, type AppsConfig, type AppsRequest, type AppsResponse, type AppsResult } from './protocol.js';

type Deploy = Extract<AppsRequest, { op: 'deploy' }>;
type Refusal = { reason: string; log?: string };

const startMs = 20_000;
const playMs = 180_000;
const installMs = 180_000;
/** An application that writes more than this is stopped: a full disk would stop Neon itself. */
const maxDataKb = 1024 * 1024;
const forwardPath = fileURLToPath(new URL('forward.js', import.meta.url));
const playerPath = fileURLToPath(new URL('../worker/player.js', import.meta.url));
const installerPath = fileURLToPath(new URL('../worker/install.js', import.meta.url));
const currentSchema = z.strictObject({ sha: shaSchema, app: appSchema });
const switchingSchema = z.strictObject({ sha: shaSchema });

const container = (name: string) => 'neon-app-' + name;
const label = 'io.neon.app=';
// The command is an argument, not part of this script; both streams go to stdout so the log keeps their order. The
// container stops with the application.
const starter = '/usr/local/bin/node /opt/neon/forward.js /run/app/app.sock "$PORT" & exec /bin/bash -o pipefail -c "$1" 2>&1';

function log(event: string, fields: Record<string, unknown>): void {
  process.stderr.write(JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

/** A result is quoted in a comment: a system error names files of this host. */
function publicMessage(error: unknown): string {
  return error instanceof Error && 'code' in error ? 'Unexpected error ' + String(error.code) + '.' : message(error);
}

async function readJSON<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

async function isThere(path: string): Promise<boolean> {
  return readdir(path).then(() => true, (error: unknown) => {
    if (!isMissing(error)) throw error;
    return false;
  });
}

/** A directory as it is, whatever an application put there. */
async function copy(from: string, to: string): Promise<void> {
  const { code } = await execute('cp', ['--archive', '--no-target-directory', '--', from, to], workerEnvironment, 120_000);
  if (code !== 0) throw new Error('The data could not be copied');
}

/** HTTP status of the first page, if there is one. */
function firstPage(socketPath: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const request = get({ socketPath, path: '/', timeout: 5000, headers: { host: 'localhost' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(undefined));
  });
}

async function stateOf(name: string): Promise<string> {
  return await exists(name) ? checkedPodman(['inspect', '--type=container', '--format', '{{.State.Status}}', '--', name], 'inspect application') : 'missing';
}

/** Why the application of a container just started cannot be used, or undefined once its first page answers. */
async function trouble(name: string, socketPath: string): Promise<Refusal | undefined> {
  let reason = 'The application did not answer within ' + startMs / 1000 + ' seconds.';
  for (const end = Date.now() + startMs; Date.now() < end; await pause(300)) {
    const status = await firstPage(socketPath);
    if (status !== undefined && status < 500) return undefined;
    if (status !== undefined) reason = 'The first page of the application answers with an error (HTTP ' + status + ').';
    else if (await stateOf(name) !== 'running') {
      reason = 'The application stopped as soon as it started.';
      break;
    }
  }
  return { reason, log: await printed(name) };
}

async function printed(name: string): Promise<string> {
  const { code, stdout } = await podman(['logs', '--tail', '40', '--', name]);
  return code === 0 ? stdout.trim().slice(-3000) : '';
}

/** The first step that did not work. */
function firstFault({ visits }: PlayReport): string | undefined {
  for (const { name, steps } of visits) {
    const failed = steps.find(({ ok }) => !ok);
    if (failed) return ('In the visit "' + name + '", `' + failed.action + '` on `' + failed.target + '` failed: ' + (failed.error ?? '')).slice(0, 500);
  }
  return undefined;
}

export class AppHost {
  /** Deployments under way or waiting for their turn, `<name>@<sha>`. */
  readonly #pending = new Set<string>();
  /** Everything that touches a container goes through here, one at a time. */
  #work: Promise<unknown> = Promise.resolve();

  constructor(private readonly config: AppsConfig) {}

  async handle(request: AppsRequest): Promise<AppsResponse> {
    const { name, sha } = request;
    const key = name + '@' + sha;
    if (this.#pending.has(key)) return { ok: true, state: 'running' };
    const last = await readJSON(this.#paths(name).result, deploymentSchema);
    if (last?.sha === sha && (request.op === 'status' || last.outcome === 'online')) return { ok: true, state: 'finished', result: last };
    if (request.op === 'status') return { ok: true, state: 'missing' };
    this.#pending.add(key);
    void this.#next(() => this.#deploy(request)).finally(() => this.#pending.delete(key));
    return { ok: true, state: 'running' };
  }

  /**
   * Starts what should be online and is not. `anew`: when the service itself starts, since the containers it had were
   * killed with it, or run an older image.
   */
  watch(anew = false): Promise<void> {
    return this.#next(async () => {
      for (const name of await readdir(this.config.root)) {
        if (!appName.safeParse(name).success) continue;
        try {
          await this.#watch(name, anew);
        } catch (error) {
          log('app_watch_failed', { name, reason: message(error) });
        }
      }
    });
  }

  /** Resolves once nothing is under way. */
  async settle(): Promise<void> {
    await this.#work;
  }

  /** `step` must handle its own failures: the queue goes on after them. */
  #next(step: () => Promise<void>): Promise<void> {
    const done = this.#work.then(step).catch((error: unknown) => log('apps_failed', { reason: message(error) }));
    this.#work = done;
    return done;
  }

  #paths(name: string) {
    const root = join(this.config.root, name);
    const sockets = join(this.config.socketsDir, name);
    const trial = join(root, 'trial');
    return {
      root, sockets, trial, socket: join(sockets, 'app.sock'), releases: join(root, 'releases'),
      data: join(root, 'data'), before: join(root, 'before'),
      current: join(root, 'app.json'), switching: join(root, 'switching.json'), result: join(root, 'result.json'),
    };
  }

  #current(name: string) {
    return readJSON(this.#paths(name).current, currentSchema);
  }

  async #deploy(request: Deploy): Promise<void> {
    const { name, sha } = request;
    const { root, result: file } = this.#paths(name);
    await mkdir(root, { recursive: true, mode: 0o700 });
    let result: AppsResult;
    try {
      const refusal = await this.#replace(request);
      result = refusal ? { outcome: 'refused', sha, ...refusal } : { outcome: 'online', sha };
    } catch (error) {
      result = { outcome: 'failed', sha, reason: publicMessage(error) };
      log('app_failed', { name, sha, reason: message(error) });
    }
    if (result.outcome !== 'online') {
      const still = (await this.#current(name))?.sha;
      if (still) result.still = still;
    }
    await atomicJSON(file, result);
    log('app_deployed', { name, sha, outcome: result.outcome, ...('reason' in result ? { reason: result.reason } : {}) });
  }

  async #replace(request: Deploy): Promise<Refusal | undefined> {
    const { name, sha, app } = request;
    const { releases } = this.#paths(name);
    await this.#restore(name);
    if ((await this.#current(name))?.sha === sha) {
      await this.#watch(name);
      return undefined;
    }
    const release = join(releases, sha);
    await rm(release, { recursive: true, force: true });
    await mkdir(release, { recursive: true, mode: 0o700 });
    const archive = await trustedFile(this.config.spoolDir, name, sha + '.tar');
    const { code } = await execute('tar', ['--extract', '--file', archive, '--directory', release, '--no-same-owner', '--no-same-permissions'], workerEnvironment, 60_000);
    if (code !== 0) throw new Error('The archive of the application could not be read');
    if (app.data) await mkdir(join(release, app.data), { recursive: true, mode: 0o700 });

    const refusal = (request.packages ? await this.#install(name, release) : undefined) ?? await this.#trial(request, release) ?? await this.#switch(request);
    const kept = (await this.#current(name))?.sha;
    for (const old of await readdir(releases)) if (old !== kept) await rm(join(releases, old), { recursive: true, force: true });
    return refusal;
  }

  /** The packages of a release, as its lock file says. */
  async #install(name: string, release: string): Promise<Refusal | undefined> {
    const installer = 'neon-install-' + name;
    const out = join(this.#paths(name).root, 'installed');
    await removeContainer(installer);
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { mode: 0o700 });
    try {
      await checkedPodman([...this.#confined(installer, name, '1g', 'slirp4netns:allow_host_loopback=false'), '--cpus=2', '--timeout', String(installMs / 1000),
        '--volume', release + ':/run/wanted:ro', '--volume', installerPath + ':/opt/install/install.js:ro', '--volume', out + ':/out:rw',
        '--entrypoint', '/usr/local/bin/node', this.config.image, '/opt/install/install.js', '/run/wanted', '/out',
      ], 'create the installer');
      await checkedPodman(['start', '--', installer], 'start the installer');
      const { code, stdout } = await podman(['wait', '--', installer], undefined, installMs + 15_000);
      const status = code === 0 ? stdout.trim() : 'none';
      if (status === '1') return { reason: 'Its packages cannot be installed.', log: await printed(installer) };
      if (status !== '0') throw new Error('The packages could not be installed');
      await rename(join(out, 'node_modules'), join(release, 'node_modules'));
      return undefined;
    } finally {
      await removeContainer(installer);
      await rm(out, { recursive: true, force: true });
    }
  }

  /** The new version on fresh data, out of reach of the web server. */
  async #trial({ name, app, visits }: Deploy, release: string): Promise<Refusal | undefined> {
    const { trial } = this.#paths(name);
    const tried = 'neon-trial-' + name;
    const [data, sockets] = [join(trial, 'data'), join(trial, 'run')];
    await removeContainer(tried);
    await rm(trial, { recursive: true, force: true });
    try {
      await mkdir(sockets, { recursive: true, mode: 0o700 });
      if (app.data) await copy(join(release, app.data), data);
      await this.#start(tried, name, { app, release, data, sockets });
      const refusal = await trouble(tried, join(sockets, 'app.sock'));
      if (refusal || !visits.length) return refusal;
      const fault = firstFault(await this.#play(name, app, visits, trial, sockets));
      return fault === undefined ? undefined : { reason: fault, log: await printed(tried) };
    } finally {
      await removeContainer(tried);
      await rm(trial, { recursive: true, force: true });
    }
  }

  async #play(name: string, app: App, visits: Visit[], trial: string, sockets: string): Promise<PlayReport> {
    const browser = 'neon-visit-' + name;
    const [asked, out] = [join(trial, 'play.json'), join(trial, 'out')];
    // For the player, what it starts is the application: here, the way to the one that already runs.
    const start = 'exec /usr/local/bin/node /opt/neon/forward.js ' + app.port + ' /run/app/app.sock';
    await atomicJSON(asked, { app: { start, port: app.port }, visits, timeoutMs: playMs - 60_000 } satisfies PlayRequest);
    await mkdir(out, { mode: 0o700 });
    await removeContainer(browser);
    try {
      await checkedPodman([...this.#confined(browser, name, '1g'), '--cpus=2', '--timeout', String(playMs / 1000),
        '--volume', asked + ':/run/neon-play.json:ro', '--volume', playerPath + ':/opt/look/player.js:ro', '--volume', forwardPath + ':/opt/neon/forward.js:ro',
        '--volume', out + ':/out:rw', '--volume', sockets + ':/run/app:rw',
        '--entrypoint', '/usr/local/bin/node', this.config.image, '/opt/look/player.js', '/run/neon-play.json', '/tmp', '/out',
      ], 'create the browser');
      await checkedPodman(['start', '--', browser], 'start the browser');
      const { code, stdout } = await podman(['wait', '--', browser], undefined, playMs + 15_000);
      if (code !== 0 || stdout.trim() !== '0') {
        log('browser_failed', { name, printed: await printed(browser) });
        throw new Error('The browser did not finish');
      }
      const report = playReport.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
      // It answered this service an instant ago: the way between the two is at fault.
      if (!report.started) throw new Error('The browser could not reach the application');
      return report;
    } finally {
      await removeContainer(browser);
    }
  }

  /** The new version takes over; `switching.json` tells a restarted service that the data may not be those of the current one. */
  async #switch({ name, sha, app }: Deploy): Promise<Refusal | undefined> {
    const { data, before, socket, current, switching } = this.#paths(name);
    await removeContainer(container(name));
    await rm(before, { recursive: true, force: true });
    if (await isThere(data)) await copy(data, before);
    await atomicJSON(switching, { sha });
    let refusal: Refusal | undefined;
    try {
      await this.#run(name, { sha, app });
      refusal = await trouble(container(name), socket);
      if (!refusal) await atomicJSON(current, { sha, app });
    } finally {
      await this.#restore(name);
    }
    return refusal;
  }

  /** Ends a switch: nothing to do once the new version is the current one, else the former one comes back with its data. */
  async #restore(name: string): Promise<void> {
    const { data, before, socket, switching } = this.#paths(name);
    const tried = await readJSON(switching, switchingSchema);
    if (!tried) return;
    const current = await this.#current(name);
    if (tried.sha !== current?.sha) {
      await removeContainer(container(name));
      await rm(data, { recursive: true, force: true });
      if (await isThere(before)) await copy(before, data);
      if (current) {
        await this.#run(name, current);
        const down = await trouble(container(name), socket);
        if (down) log('app_down', { name, sha: current.sha, reason: down.reason });
      }
    }
    await rm(switching);
  }

  async #watch(name: string, anew = false): Promise<void> {
    const { data } = this.#paths(name);
    await this.#restore(name);
    const current = await this.#current(name);
    if (!current) return;
    const state = await stateOf(container(name));
    const size = await isThere(data) ? Number.parseInt((await execute('du', ['-sk', '--', data], workerEnvironment)).stdout, 10) : 0;
    if (size > maxDataKb) {
      if (state === 'missing') return;
      await removeContainer(container(name));
      log('app_stopped', { name, reason: 'its data take ' + size + ' KB, the limit is ' + maxDataKb });
    } else if (anew || state !== 'running') {
      await this.#run(name, current);
      log('app_started', { name, sha: current.sha, after: state });
    }
  }

  /** The version that is, or may become, the current one, with the real data. */
  async #run(name: string, { sha, app }: { sha: string; app: App }): Promise<void> {
    const { sockets, data, releases } = this.#paths(name);
    const release = join(releases, sha);
    await mkdir(sockets, { recursive: true, mode: 0o750 });
    // The first version starts with what the repository holds there.
    if (app.data && !await isThere(data)) await copy(join(release, app.data), data);
    await this.#start(container(name), name, { app, release, data, sockets });
  }

  async #start(id: string, name: string, { app, release, data, sockets }: { app: App; release: string; data: string; sockets: string }): Promise<void> {
    await removeContainer(id);
    await checkedPodman([...this.#confined(id, name, '512m'), '--cpus=1', '--env', 'PORT=' + app.port, '--workdir', '/app',
      '--volume', release + ':/app:ro', ...(app.data ? ['--volume', data + ':/app/' + app.data.replace(/\/$/, '') + ':rw'] : []),
      ...sourceVolumes(this.config.sourcesDir, app.sources),
      '--volume', sockets + ':/run/app:rw', '--volume', forwardPath + ':/opt/neon/forward.js:ro',
      '--entrypoint', '/bin/bash', this.config.image, '-c', starter, 'neon-app', app.start,
    ], 'create the application');
    await checkedPodman(['start', '--', id], 'start the application');
  }

  /** Root in there is the user of this service, without any capability, and owns the files it mounts. */
  #confined(id: string, name: string, memory: string, network = 'none'): string[] {
    return [
      'create', '--name', id, '--label', label + name, '--pull=never', '--user', '0:0', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--network', network, '--pids-limit=128', '--memory=' + memory, '--log-driver=k8s-file', '--log-opt=max-size=1mb',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=320m,mode=1777', '--env', 'HOME=/tmp', '--env', 'TMPDIR=/tmp', '--env', 'LANG=C.UTF-8',
    ];
  }
}
