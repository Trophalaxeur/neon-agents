// Runs in the worker or the browser image, mounted alone, with the network and nothing to steal: puts the npm packages
// that `<from>/package.json` names in `<out>`. No script of a package runs, and every package comes from the npm
// registry, whatever the files ask for. With a date, the lock file may be missing or behind: it follows the manifest,
// with versions published before that date. Without one, the lock file is taken as it is, or refused.
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Entry {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  inBundle?: boolean;
  hasInstallScript?: boolean;
}

/** Exit codes: 1 when the files are at fault, 75 when another try may do better. */
const refused = 1;
const passing = 75;
const registry = 'https://registry.npmjs.org/';
const [manifest, lock] = ['package.json', 'package-lock.json'];
const [from, out, before] = process.argv.slice(2);
if (!from || !out) throw new Error('Expected the files to install from and an output directory');

function stop(message: string, code: number): never {
  console.log(message);
  process.exit(code);
}

function npm(...args: string[]): void {
  const { status, stdout, stderr, error } = spawnSync('npm', [
    ...args, '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error', '--cache=' + join(work, '.npm'), '--registry=' + registry,
  ], { cwd: work, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (status === 0) return;
  const said = stdout + stderr;
  const code = /npm error code (\S+)/.exec(said)?.[1] ?? '';
  const network = /^(?:E429|E5\d\d|EAI_AGAIN|ENOTFOUND|ECONN\w+|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ERR_SOCKET_TIMEOUT|FETCH_ERROR)$/.test(code);
  // Without a status npm was killed, or never started.
  stop(said.split('\n').filter((line) => line.trim() && !line.includes('A complete log of this run')).join('\n') || String(error ?? 'npm was stopped'), network || status === null ? passing : refused);
}

const work = join(process.env.TMPDIR ?? '/tmp', 'packages');
mkdirSync(work);
for (const name of [manifest, lock]) if (existsSync(join(from, name))) copyFileSync(join(from, name), join(work, name));

if (before) npm('install', '--package-lock-only', '--before=' + before);
const { packages } = JSON.parse(readFileSync(join(work, lock), 'utf8')) as { packages?: Record<string, Entry> };
if (!packages) stop(lock + ' has an old format: npm 7 or later must write it.', refused);
// `"mocha": "npm:something-else"`: the name says one package, the project runs another one.
const { dependencies, devDependencies, optionalDependencies } = packages[''] ?? {};
const aliases = Object.entries({ ...dependencies, ...devDependencies, ...optionalDependencies }).filter(([, wanted]) => wanted.startsWith('npm:')).map(([name]) => name);
if (aliases.length) stop('A package goes by its own name, not under the one of another: ' + aliases.join(', '), refused);
const entries = Object.entries(packages).filter(([path, { inBundle }]) => path && !inBundle);
const foreign = entries.filter(([, entry]) => entry.link || !entry.resolved?.startsWith(registry) || !entry.integrity).map(([path]) => path);
if (foreign.length) stop('Only packages of the npm registry can be installed, not: ' + foreign.join(', '), refused);
npm('ci');

const scripts = entries.filter(([, { hasInstallScript }]) => hasInstallScript).map(([path]) => path.replace(/^.*node_modules\//, ''));
if (scripts.length) console.log('Installed without running their install script, which may be what makes them work: ' + scripts.join(', '));
mkdirSync(join(work, 'node_modules'), { recursive: true });
cpSync(join(work, 'node_modules'), join(out, 'node_modules'), { recursive: true, verbatimSymlinks: true });
copyFileSync(join(work, lock), join(out, lock));
