// Lint check of the fixture: small, deterministic rules on every source and test file.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const rules = [
  ['no tab', (text) => !text.includes('\t')],
  ['no trailing space', (text) => !/ $/m.test(text)],
  ['ends with one newline', (text) => text.endsWith('\n') && !text.endsWith('\n\n')],
  ['no TODO left', (text) => !text.includes('TODO')],
];

const files = ['src', 'test'].flatMap((directory) => readdirSync(directory, { recursive: true }).map((name) => join(directory, name)))
  .filter((file) => /\.(?:ts|mjs)$/.test(file)).sort();
const problems = files.flatMap((file) => {
  const text = readFileSync(file, 'utf8');
  return rules.filter(([, holds]) => !holds(text)).map(([rule]) => file + ': ' + rule);
});
for (const problem of problems) console.error(problem);
console.log(files.length + ' files, ' + problems.length + ' problems');
process.exitCode = problems.length ? 1 : 0;
