// Small, deterministic rules on every source, page and test, with no dependency: layout, then the syntax of the scripts.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const rules = [
  ['no tab', (text) => !text.includes('\t')],
  ['no trailing space', (text) => !/ $/m.test(text)],
  ['ends with one newline', (text) => text.endsWith('\n') && !text.endsWith('\n\n')],
  ['no TODO left', (text) => !text.includes('TODO')],
];

const files = ['public', 'src', 'test'].filter((directory) => existsSync(directory))
  .flatMap((directory) => readdirSync(directory, { recursive: true }).map((name) => join(directory, name)))
  .filter((file) => /\.(?:css|html|js|mjs|ts)$/.test(file)).sort();
const problems = files.flatMap((file) => {
  const text = readFileSync(file, 'utf8');
  const broken = rules.filter(([, holds]) => !holds(text)).map(([rule]) => file + ': ' + rule);
  if (!/\.(?:js|mjs|ts)$/.test(file)) return broken;
  const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  return checked.status === 0 ? broken : [...broken, file + ': ' + checked.stderr.trim()];
});
for (const problem of problems) console.error(problem);
console.log(files.length + ' files, ' + problems.length + ' problems');
process.exitCode = problems.length ? 1 : 0;
