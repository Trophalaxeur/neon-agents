import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AppHost } from '../src/apps/host.js';
import { requestApps, startApps } from '../src/apps/index.js';
import type { AppsConfig, AppsRequest, AppsResult } from '../src/apps/protocol.js';
import { workerEnvironment } from '../src/worker/exec.js';

/**
 * Stands in for podman, and really runs the applications, on the host: a container is a process group, its mounts are
 * a copy of the release with a link to its data. The browser only says that every step works, except on `Missing`. The
 * installer has every package, except `nowhere`, and `offline` for want of a network.
 */
const fakePodman = `
const { spawn } = require("node:child_process");
const { appendFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const root = process.env.HOME + "/podman/";
const [, command, ...args] = process.argv.slice(2);
mkdirSync(root, { recursive: true });
appendFileSync(process.env.HOME + "/podman.log", JSON.stringify([command, ...args]) + "\\n");
const name = command === "create" ? args[args.indexOf("--name") + 1] : args.at(-1);
const file = root + name + ".json";
const kept = () => JSON.parse(readFileSync(file, "utf8"));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const all = (list, flag) => list.filter((_, index) => list[index - 1] === flag);
switch (command) {
  case "container": process.exit(existsSync(file) ? 0 : 1);
  case "create": writeFileSync(file, JSON.stringify({ args })); break;
  case "start": {
    const { args } = kept();
    const mounts = Object.fromEntries(all(args, "--volume").map((volume) => volume.split(":").slice(0, 2).reverse()));
    if (name.startsWith("neon-visit-")) {
      const { app: { start }, visits } = JSON.parse(readFileSync(mounts["/run/neon-play.json"], "utf8"));
      const started = start.split(" ").filter((word) => /^\\/(opt|run)\\//.test(word)).every((path) => Object.keys(mounts).some((inside) => path.startsWith(inside)));
      writeFileSync(mounts["/out"] + "/report.json", JSON.stringify({ started, log: "", visits: visits.map(({ name, steps }) => ({
        name, errors: [], text: "", shots: [], steps: steps.map((step) => step.target.includes("Missing") ? { ...step, ok: false, error: "Nothing matches." } : { ...step, ok: true }),
      })) }));
      break;
    }
    if (name.startsWith("neon-install-")) {
      const { dependencies } = JSON.parse(readFileSync(mounts["/run/wanted"] + "/package.json", "utf8"));
      const status = dependencies.nowhere ? 1 : dependencies.offline ? 75 : 0;
      writeFileSync(root + name + ".log", status ? "npm error" : "");
      writeFileSync(file, JSON.stringify({ args, status }));
      for (const [name] of Object.entries(dependencies)) {
        mkdirSync(mounts["/out"] + "/node_modules/" + name, { recursive: true });
        writeFileSync(mounts["/out"] + "/node_modules/" + name + "/package.json", JSON.stringify({ name, type: "module", exports: "./index.js" }));
        writeFileSync(mounts["/out"] + "/node_modules/" + name + "/index.js", "export const total = 7;");
      }
      break;
    }
    const app = root + name + ".app";
    rmSync(app, { recursive: true, force: true });
    cpSync(mounts["/app"], app, { recursive: true });
    for (const [inside, outside] of Object.entries(mounts)) if (inside.startsWith("/app/")) {
      rmSync(app + inside.slice(4), { recursive: true, force: true });
      symlinkSync(outside, app + inside.slice(4));
    }
    const script = args.at(-3).replace("/usr/local/bin/node", process.execPath).replace("/opt/neon/forward.js", mounts["/opt/neon/forward.js"]).replace("/run/app", mounts["/run/app"]);
    const printed = openSync(root + name + ".log", "w");
    const env = Object.fromEntries(all(args, "--env").map((pair) => pair.split("=")));
    const child = spawn("/bin/bash", ["-c", script, "neon-app", args.at(-1)], { cwd: app, detached: true, stdio: ["ignore", printed, "ignore"], env: { PATH: process.env.PATH, ...env } });
    child.unref();
    writeFileSync(file, JSON.stringify({ args, pid: child.pid }));
    break;
  }
  case "inspect": console.log(alive(kept().pid) ? "running" : "exited"); break;
  case "logs": console.log(readFileSync(root + name + ".log", "utf8")); break;
  case "wait": console.log(kept().status ?? 0); break;
  case "rm": {
    // As podman does once its monitor was killed.
    if (existsSync(root + name + ".stuck")) { rmSync(root + name + ".stuck"); process.exit(125); }
    const { pid } = kept();
    // The process that carries the socket outlives an application that stopped by itself: here the group ends both.
    try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
    rmSync(file);
    break;
  }
  default: process.exit(125);
}
`;

/** Counts its visits in `data/visits`, a file an older version may have written. */
const source = (version: string, more = '') => `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
const before = existsSync('data/visits') ? readFileSync('data/visits', 'utf8') : '';
${more}
createServer((request, response) => {
  if (request.url === '/visit') appendFileSync('data/visits', '${version}');
  response.end('${version}:' + readFileSync('data/seed', 'utf8') + ':' + (existsSync('data/visits') ? readFileSync('data/visits', 'utf8') : ''));
}).listen(process.env.PORT);
`;

const home = mkdtempSync(join(tmpdir(), 'neon-apps-home-'));
mkdirSync(join(home, 'bin'));
writeFileSync(join(home, 'bin', 'podman'), '#!' + process.execPath + '\n' + fakePodman, { mode: 0o700 });
Object.assign(workerEnvironment, { HOME: home, PATH: join(home, 'bin') + ':' + workerEnvironment.PATH });
after(() => rmSync(home, { recursive: true, force: true }));

/** Each test has its own service and its own application: they run side by side. */
function setup(t: TestContext, name: string) {
  const root = mkdtempSync(join(tmpdir(), 'neon-apps-'));
  const config: AppsConfig = {
    socketPath: join(root, 'service', 'apps.sock'), spoolDir: join(root, 'spool'), root: join(root, 'apps'), socketsDir: join(root, 'sockets'), image: 'localhost/neon-browser:test', sourcesDir: join(root, 'sources'),
  };
  mkdirSync(config.spoolDir, { mode: 0o750 });
  for (const dir of [config.root, config.socketsDir, join(root, 'service')]) mkdirSync(dir, { mode: 0o700 });
  const container = join(home, 'podman', 'neon-app-' + name + '.json');
  const pid = () => (JSON.parse(readFileSync(container, 'utf8')) as { pid: number }).pid;
  t.after(() => {
    // The application still online; everything else was removed by the service.
    if (existsSync(container)) process.kill(-pid(), 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });

  /** Leaves an archive as the controller does; the port differs between versions, which overlap here, and stays below those the system hands out. */
  let port = 20_000 + Math.floor(Math.random() * 12_000);
  const request = (letter: string, code: string, target = 'Shelf'): Extract<AppsRequest, { op: 'deploy' }> => {
    const sha = letter.repeat(40);
    const tree = join(root, 'tree-' + letter);
    mkdirSync(join(tree, 'data'), { recursive: true });
    writeFileSync(join(tree, 'server.mjs'), code);
    writeFileSync(join(tree, 'data', 'seed'), 'seed');
    const spool = join(config.spoolDir, name);
    mkdirSync(spool, { recursive: true, mode: 0o750 });
    execFileSync('tar', ['--create', '--file', join(spool, sha + '.tar'), '--directory', tree, '.']);
    chmodSync(join(spool, sha + '.tar'), 0o640);
    return {
      op: 'deploy', name, sha, app: { start: 'exec ' + process.execPath + ' server.mjs', port: port++, data: 'data/' },
      visits: [{ name: 'Read the shelf', steps: [{ action: 'see', target, value: '' }] }],
    };
  };
  const page = (path = '/') => new Promise<string>((resolve, reject) => {
    get({ socketPath: join(config.socketsDir, name, 'app.sock'), path }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve(text));
    }).on('error', reject);
  });
  const host = new AppHost(config);
  const deploy = async (asked: Extract<AppsRequest, { op: 'deploy' }>, by = host): Promise<AppsResult> => {
    assert.deepEqual(await by.handle(asked), { ok: true, state: 'running' });
    assert.deepEqual(await by.handle({ op: 'status', name: asked.name, sha: asked.sha }), { ok: true, state: 'running' });
    await by.settle();
    const answer = await by.handle({ op: 'status', name: asked.name, sha: asked.sha });
    assert.ok(answer.ok && answer.state === 'finished', JSON.stringify(answer));
    return answer.result;
  };
  const calls = () => readFileSync(join(home, 'podman.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
  return { root: join(config.root, name), config, host, pid, request, deploy, page, calls };
}

const [a, b, c] = ['a', 'b', 'c'].map((letter) => letter.repeat(40)) as [string, string, string];

describe('the test environment', { concurrency: true }, () => {
  test('a version takes the data of the one before, and leaves its place back when it does not work with them', async (t) => {
    const { host, request, deploy, page, calls } = setup(t, 'shelf');
    assert.deepEqual(await host.handle({ op: 'status', name: 'shelf', sha: a }), { ok: true, state: 'missing' });
    assert.deepEqual(await deploy(request('a', source('1'))), { outcome: 'online', sha: a });
    assert.equal(await page('/visit'), '1:seed:1', 'the first version starts with the data of its repository');
    const create = calls().find(([command, , id]) => command === 'create' && id === 'neon-app-shelf')!;
    assert.equal(create[create.indexOf('--network') + 1], 'none');
    for (const guard of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=512m', '--pids-limit=128']) assert.ok(create.includes(guard), guard);

    assert.deepEqual(await deploy(request('b', source('2'))), { outcome: 'online', sha: b });
    assert.equal(await page('/visit'), '2:seed:12', 'the data stay');

    // Works on fresh data only: seen once it has the real ones, which it damages before it stops.
    const refused = await deploy(request('c', source('3', "if (before) { appendFileSync('data/visits', 'damaged'); throw new Error('Unknown format: ' + before); }")));
    assert.ok(refused.outcome === 'refused' && refused.still === b);
    assert.equal(refused.reason, 'The application stopped as soon as it started.');
    assert.match(refused.log!, /Unknown format: 12/);
    assert.equal(await page(), '2:seed:12', 'the version before is back, with its data');
  });

  test('a version whose visits fail never touches the one online, and a deployment that failed can be asked again', async (t) => {
    const { root, config, host, request, deploy, page, calls } = setup(t, 'pantry');
    await deploy(request('a', source('1')));
    const known = calls().length;
    const faulty = await deploy(request('b', source('2'), 'Missing'));
    assert.ok(faulty.outcome === 'refused' && faulty.still === a && faulty.reason === 'In the visit "Read the shelf", `see` on `Missing` failed: Nothing matches.', JSON.stringify(faulty));
    assert.ok(!calls().slice(known).some((call) => call[0] === 'rm' && call.at(-1) === 'neon-app-pantry'));

    // Nothing was left for the service: that says nothing about the version.
    const lost = request('c', source('3'));
    rmSync(join(config.spoolDir, 'pantry', c + '.tar'));
    const failed = await deploy(lost);
    assert.ok(failed.outcome === 'failed' && failed.still === a);
    assert.deepEqual(await deploy(request('c', source('3'))), { outcome: 'online', sha: c });
    assert.deepEqual(await host.handle(lost), { ok: true, state: 'finished', result: { outcome: 'online', sha: c } }, 'online already');
    assert.equal(await page(), '3:seed:');
    assert.deepEqual(readdirSync(join(root, 'releases')), [c]);
    assert.ok(!existsSync(join(root, 'trial')));
  });

  test('a version runs with the packages of its lock file and the outside data it names', async (t) => {
    const { root, config, request, deploy, page, calls } = setup(t, 'cellar');
    const packaged = (letter: string, name: string) => {
      const asked = request(letter, source('1').replace("import { createServer }", "import { total } from '" + name + "';\nimport { createServer }").replace("'1:'", 'total + \':\''));
      const archive = join(config.spoolDir, 'cellar', asked.sha + '.tar');
      writeFileSync(join(config.spoolDir, 'package.json'), JSON.stringify({ dependencies: { [name]: '1.0.0' } }));
      execFileSync('tar', ['--append', '--file', archive, '--directory', config.spoolDir, 'package.json']);
      return { ...asked, packages: true as const, app: { ...asked.app, sources: ['neon-journal'] } };
    };
    const refused = await deploy(packaged('a', 'nowhere'));
    assert.ok(refused.outcome === 'refused' && refused.reason === 'Its packages cannot be installed.' && refused.log === 'npm error');
    assert.equal((await deploy(packaged('b', 'offline'))).outcome, 'failed', 'that says nothing about the version');
    assert.deepEqual(await deploy(packaged('c', 'tally')), { outcome: 'online', sha: c });
    assert.equal(await page(), '7:seed:');
    assert.ok(!existsSync(join(root, 'installed')));
    const created = (id: string) => calls().findLast((call) => call[0] === 'create' && call[2] === id)!;
    assert.equal(created('neon-install-cellar')[created('neon-install-cellar').indexOf('--network') + 1], 'slirp4netns:allow_host_loopback=false');
    assert.equal(created('neon-app-cellar')[created('neon-app-cellar').indexOf('--network') + 1], 'none');
    assert.ok(created('neon-app-cellar').includes(join(config.sourcesDir!, 'neon-journal') + ':/sources/neon-journal:ro'));
  });

  test('a restarted service puts everything back online, also after a switch that never ended', async (t) => {
    const { root, config, pid, request, deploy, page } = setup(t, 'garden');
    assert.equal((await deploy(request('a', source('1')))).outcome, 'online');
    await page('/visit');
    process.kill(-pid(), 'SIGKILL');
    await new AppHost(config).watch();
    assert.equal(await until(() => page()), '1:seed:1');
    const before = pid();
    await new AppHost(config).watch();
    assert.equal(pid(), before, 'what runs is left alone');
    writeFileSync(join(home, 'podman', 'neon-app-garden.stuck'), '');
    await new AppHost(config).watch(true);
    assert.notEqual(pid(), before, 'unless the service starts');

    // The service died while another version was trying the real data.
    mkdirSync(join(root, 'before'));
    writeFileSync(join(root, 'before', 'seed'), 'seed');
    writeFileSync(join(root, 'before', 'visits'), '1');
    writeFileSync(join(root, 'data', 'visits'), 'damaged');
    writeFileSync(join(root, 'switching.json'), JSON.stringify({ sha: b }));
    await new AppHost(config).watch();
    assert.equal(await until(() => page()), '1:seed:1');
    assert.ok(!existsSync(join(root, 'switching.json')));
  });
});

/** The application takes an instant to listen again. */
async function until<T>(read: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await read();
    } catch (error) {
      if (tries === 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

test('the service answers on its own socket and takes no other request', async (t) => {
  const { config, request } = setup(t, 'attic');
  const listening = await startApps(config);
  t.after(() => new Promise((resolve) => listening.close(resolve)));
  const { name, sha } = request('a', source('1'));
  assert.deepEqual(await requestApps(config.socketPath, { op: 'status', name, sha }), { ok: true, state: 'missing' });
  await assert.rejects(requestApps(config.socketPath, { op: 'status', name: '../control', sha }), /Invalid string/);
});

test('the forwarder leads from a port to a socket, for the browser that tries an application', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'neon-forward-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const socket = join(root, 'app.sock');
  const application = createServer((asked, response) => {
    let body = '';
    asked.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; }).on('end', () => response.end('got ' + body));
  }).listen(socket);
  t.after(() => application.close());
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const forwarder = spawn(process.execPath, [fileURLToPath(new URL('../src/apps/forward.js', import.meta.url)), String(port), socket], { stdio: 'ignore' });
  t.after(() => forwarder.kill('SIGKILL'));
  const answer = await until(() => fetch('http://localhost:' + port, { method: 'POST', body: 'x'.repeat(200_000) }));
  assert.equal(await answer.text(), 'got ' + 'x'.repeat(200_000));
});
