import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { directPackages, keyOf, namesPackages, newAliases } from '../src/packages.js';
import { workerEnvironment } from '../src/worker/exec.js';
import type { WorkerConfig, WorkerRequest, WorkerResponse } from '../src/worker/index.js';
import { WorkerRunner } from '../src/worker/runner.js';
import { candidateChanges, ensureCheckout } from '../src/worker/workspace.js';

/** Stands in for npm: the registry has every package, but for a few names that say what goes wrong. */
const fakeNpm = `
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const fail = (code, text) => { console.error("npm error code " + code + "\\nnpm error " + text + "\\nnpm error A complete log of this run can be found in: /tmp"); process.exit(1); };
const { dependencies = {} } = read("package.json");
for (const option of ["--ignore-scripts", "--registry=https://registry.npmjs.org/"]) if (!process.argv.includes(option)) fail("ETEST", "without " + option);
if (process.argv[2] === "install") {
  if (!process.argv.some((option) => /^--before=\\d{4}-\\d{2}-\\d{2}$/.test(option))) fail("ETEST", "without a date");
  if (dependencies.nowhere) fail("E404", "nowhere is not in this registry.");
  if (dependencies.offline) fail("EAI_AGAIN", "request to the registry failed");
  const old = existsSync("package-lock.json") ? read("package-lock.json").packages : {};
  const entries = Object.entries(dependencies).map(([name, version]) => ["node_modules/" + name, old["node_modules/" + name] ?? {
    version: version.replace("^", ""), license: "MIT", integrity: "sha512-" + name,
    resolved: name === "foreign" ? "https://example.org/foreign.tgz" : "https://registry.npmjs.org/" + name + ".tgz",
    ...(name === "native" ? { hasInstallScript: true } : {}),
  }]);
  writeFileSync("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies }, ...Object.fromEntries(entries) } }));
} else {
  const { packages } = read("package-lock.json");
  if (JSON.stringify(packages[""].dependencies) !== JSON.stringify(dependencies)) fail("EUSAGE", "package.json and package-lock.json are not in sync.");
  for (const path of Object.keys(packages)) if (path) { mkdirSync(path, { recursive: true }); writeFileSync(path + "/index.js", ""); }
}
`;

/** Stands in for podman: it runs the installer for real, on the host, and nothing else. */
const fakePodman = `
const { spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const root = process.env.HOME + "/podman/";
const [, command, ...args] = process.argv.slice(2);
mkdirSync(root, { recursive: true });
appendFileSync(process.env.HOME + "/podman.log", JSON.stringify([command, ...args]) + "\\n");
const name = args.at(-1);
const kept = () => JSON.parse(readFileSync(root + name, "utf8"));
switch (command) {
  case "container": process.exit(existsSync(root + name) ? 0 : 1);
  case "create": writeFileSync(root + args[args.indexOf("--name") + 1], JSON.stringify({ args, status: 0, log: "" })); break;
  case "start": {
    const { args } = kept();
    const mounts = Object.fromEntries(args.filter((_, index) => args[index - 1] === "--volume").map((volume) => volume.split(":").slice(0, 2).reverse()));
    const at = args.indexOf("/opt/install/install.js");
    if (at < 0) break;
    const { status, stdout, stderr } = spawnSync(process.execPath, args.slice(at).map((argument) => mounts[argument] ?? argument), {
      encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: mkdtempSync(process.env.HOME + "/tmp-") },
    });
    writeFileSync(root + name, JSON.stringify({ args, status, log: stdout + stderr }));
    break;
  }
  case "ps": break;
  case "inspect": console.log("exited " + kept().status); break;
  case "logs": console.log(kept().log); break;
  case "rm": rmSync(root + name); break;
  default: process.exit(125);
}
`;

const manifest = (dependencies?: Record<string, string>) => JSON.stringify({ name: 'shelf', private: true, ...(dependencies ? { dependencies } : {}) }, null, 2) + '\n';

/** A worker with the checkout of one run, whose repository names no package. */
async function setup(t: TestContext, runId: string) {
  const root = mkdtempSync(join(tmpdir(), 'neon-packages-'));
  const { HOME, PATH } = workerEnvironment;
  t.after(() => {
    Object.assign(workerEnvironment, { HOME, PATH });
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'bin'));
  for (const [name, text] of Object.entries({ npm: fakeNpm, podman: fakePodman })) writeFileSync(join(root, 'bin', name), '#!' + process.execPath + '\n' + text, { mode: 0o700 });
  Object.assign(workerEnvironment, { HOME: root, PATH: join(root, 'bin') + ':' + PATH });
  const config: WorkerConfig = {
    socketPath: join(root, 'worker.sock'), spoolDir: join(root, 'spool'), workRoot: join(root, 'worker'), codexHome: join(root, 'codex'), claudeHome: join(root, 'claude'),
    image: 'localhost/neon-worker:test', browserImage: 'localhost/neon-browser:test', sourcesDir: join(root, 'sources'), attemptTimeoutMs: 10_000, verifyTimeoutMs: 5000, slots: { write: 1, read: 1, check: 2 },
  };
  mkdirSync(config.spoolDir, { mode: 0o750 });
  for (const dir of [config.workRoot, config.codexHome, config.claudeHome]) mkdirSync(dir, { mode: 0o700 });
  const origin = join(root, 'origin');
  mkdirSync(origin);
  writeFileSync(join(origin, 'package.json'), manifest());
  writeFileSync(join(origin, '.gitignore'), 'node_modules/\nbuild/\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', origin, '-c', 'user.name=Test', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '--initial-branch=main');
  git('add', '.');
  git('commit', '-m', 'Seed');
  const spool = join(config.spoolDir, runId);
  mkdirSync(spool, { mode: 0o750 });
  git('bundle', 'create', join(spool, 'base.bundle'), 'main');
  chmodSync(join(spool, 'base.bundle'), 0o640);
  const baseSha = git('rev-parse', 'HEAD');
  const checkout = await ensureCheckout(config, runId, baseSha);

  const runner = new WorkerRunner(config);
  const creates = () => existsSync(join(root, 'podman.log')) ? readFileSync(join(root, 'podman.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]).filter(([command]) => command === 'create') : [];
  let attempts = 0;
  const install = async (sha?: string) => {
    const attempt = { runId, attemptId: 'install-' + ++attempts };
    const asked: WorkerRequest = { op: 'installStart', ...attempt, ...(sha ? { sha } : {}), before: '2026-12-18' };
    const started = await runner.handle(asked);
    const ended: WorkerResponse = await runner.handle({ op: 'status', ...attempt });
    assert.ok('state' in ended && ended.state === 'finished');
    return { at: 'state' in started ? started.state : undefined, result: ended.result };
  };
  /** Leaves an archive for a commit, as the controller does. */
  const stage = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(root, 'candidate-'));
    for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
    rmSync(join(spool, 'candidate.tar'), { force: true });
    execFileSync('tar', ['--create', '--file', join(spool, 'candidate.tar'), '--directory', dir, ...Object.keys(files)]);
    chmodSync(join(spool, 'candidate.tar'), 0o640);
  };
  return { root, config, runner, checkout, baseSha, creates, install, stage };
}

const sha = 'a'.repeat(40);

test('the packages a dev turn names are installed once, and its lock file is the one npm wrote', async (t) => {
  const { config, runner, checkout, baseSha, creates, install, stage } = await setup(t, 'run-1');
  // Nothing asked for: no container, and no lock file of the agent's own.
  writeFileSync(join(checkout, 'package-lock.json'), '{}');
  assert.deepEqual(await install(), { at: 'finished', result: { outcome: 'packages', installed: true, log: '' } });
  assert.equal(existsSync(join(checkout, 'package-lock.json')), false);
  assert.equal(creates().length, 0);

  writeFileSync(join(checkout, 'package.json'), manifest({ tally: '^1.3.0', native: '2.0.0' }));
  writeFileSync(join(checkout, 'package-lock.json'), '{"packages":{"node_modules/tally":{"resolved":"https://example.org/tally.tgz"}}}');
  mkdirSync(join(checkout, 'build'));
  writeFileSync(join(checkout, 'build', 'page.js'), 'built');
  const { at, result } = await install();
  assert.equal(at, 'running');
  const lock = readFileSync(join(checkout, 'package-lock.json'), 'utf8');
  assert.deepEqual(directPackages(lock), ['native 2.0.0 (MIT)', 'tally 1.3.0 (MIT)']);
  const key = keyOf(manifest({ tally: '^1.3.0', native: '2.0.0' }), lock);
  assert.deepEqual(result, { outcome: 'packages', installed: true, key, log: 'Installed without running their install script, which may be what makes them work: native' });
  const [created] = creates();
  assert.equal(created![created!.indexOf('--network') + 1], 'slirp4netns:allow_host_loopback=false');
  assert.ok(!created!.some((argument) => argument.includes(config.codexHome) || argument.includes(checkout)), 'neither a provider session nor the checkout');
  assert.deepEqual((await candidateChanges(config, 'run-1')).map(({ path }) => path), ['package-lock.json', 'package.json'], 'what the repository ignores is no part of the change');

  // The same files again, from the checkout or from the commit made of it: nothing runs.
  assert.equal((await install()).at, 'finished');
  stage({ 'package.json': manifest({ tally: '^1.3.0', native: '2.0.0' }), 'package-lock.json': lock });
  assert.deepEqual((await install(sha)).result, { outcome: 'packages', installed: true, key, log: '' });
  assert.equal(creates().length, 1);

  // A commit whose two files disagree is refused as it is.
  stage({ 'package.json': manifest({ tally: '^2.0.0' }), 'package-lock.json': lock });
  const refused = (await install(sha)).result;
  assert.ok(refused.outcome === 'packages' && !refused.installed && /not in sync/.test(refused.log) && !/complete log/.test(refused.log));

  const mounted = () => creates().at(-1)!.filter((_, index, all) => all[index - 1] === '--volume');
  const packages = join(config.workRoot, 'packages', key, 'node_modules');
  await runner.handle({ op: 'checkStart', runId: 'run-1', attemptId: 'check-1', sha, command: 'node --test', packages: key });
  assert.ok(mounted().includes(packages + ':/tmp/candidate/node_modules:O'));
  await runner.handle({ op: 'start', runId: 'run-1', attemptId: 'dev-1', baseSha, provider: 'codex', prompt: 'Go on', packages: key, sources: ['neon-journal'] });
  assert.ok(mounted().includes(packages + ':/workspace/node_modules:O'));
  assert.ok(mounted().includes(join(config.sourcesDir!, 'neon-journal') + ':/sources/neon-journal:ro'));
  await runner.handle({ op: 'playStart', runId: 'run-1', attemptId: 'play-1', sha, app: { start: 'node src/server.js', port: 3000, sources: ['neon-journal'] }, visits: [{ name: 'Open', steps: [{ action: 'open', target: '/', value: '' }] }], packages: key });
  assert.ok(mounted().includes(packages + ':/tmp/candidate/node_modules:ro') && mounted().includes(join(config.sourcesDir!, 'neon-journal') + ':/sources/neon-journal:ro'));
  await assert.rejects(runner.handle({ op: 'checkStart', runId: 'run-1', attemptId: 'check-2', sha, command: 'node --test', packages: 'b'.repeat(64) }), /ENOENT/);
});

test('a package that does not exist or does not come from the registry is refused, and a failing network is tried again', async (t) => {
  const { checkout, install } = await setup(t, 'run-2');
  for (const [name, expected] of [['nowhere', /nowhere is not in this registry/], ['foreign', /Only packages of the npm registry can be installed, not: node_modules\/foreign/]] as const) {
    writeFileSync(join(checkout, 'package.json'), manifest({ [name]: '1.0.0' }));
    const { result } = await install();
    assert.ok(result.outcome === 'packages' && !result.installed && expected.test(result.log), name);
  }
  // A project may have a package under another name already: `newAliases` judges what a story adds.
  writeFileSync(join(checkout, 'package.json'), manifest({ mocha: 'npm:nothing@1.0.0' }));
  const aliased = (await install()).result;
  assert.ok(aliased.outcome === 'packages' && aliased.installed);
  writeFileSync(join(checkout, 'package.json'), manifest({ offline: '1.0.0' }));
  const { result } = await install();
  assert.ok(result.outcome === 'interrupted' && /EAI_AGAIN/.test(result.message));
});

test('a package may keep the name the project gave it, not get a new one', () => {
  const before = manifest({ d3: '7.9.0', 'react-18': 'npm:react@^18.3.0' });
  assert.deepEqual(newAliases(before, manifest({ d3: '7.9.0', 'react-18': 'npm:react@^18.4.0', marked: '16.0.0' })), []);
  assert.deepEqual(newAliases(before, manifest({ d3: 'npm:nothing@1.0.0', 'react-18': 'npm:@other/react@18.3.0' })), ['d3', 'react-18']);
  assert.deepEqual(newAliases(undefined, JSON.stringify({ devDependencies: { mocha: 'npm:nothing' } })), ['mocha']);
  assert.deepEqual(newAliases(before, undefined), []);
});

test('what a manifest names, and what a lock file says of it', () => {
  assert.equal(namesPackages(manifest()), false);
  assert.equal(namesPackages(manifest({ d3: '7' })), true);
  assert.equal(namesPackages('{ not JSON'), true, 'npm says what is wrong with it');
  assert.deepEqual(directPackages(undefined), []);
  assert.deepEqual(directPackages(JSON.stringify({ packages: {
    '': { dependencies: { d3: '^7.9.0' }, devDependencies: { odd: '1' } }, 'node_modules/d3': { version: '7.9.0', license: 'ISC' }, 'node_modules/d3-array': { version: '3.2.4' }, 'node_modules/odd': { version: '1.0.0' },
  } })), ['d3 7.9.0 (ISC)', 'odd 1.0.0 (no license named)']);
});
