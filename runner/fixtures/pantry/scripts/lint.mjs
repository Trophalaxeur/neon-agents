// Fixture check: every source file ends with a newline.
import { readFileSync, readdirSync } from 'node:fs';

for (const name of readdirSync('src')) {
  if (!readFileSync('src/' + name, 'utf8').endsWith('\n')) process.exit(1);
}
