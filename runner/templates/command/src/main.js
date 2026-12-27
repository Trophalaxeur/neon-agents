#!/usr/bin/env node
// The command line. `run` returns what to print and the exit code, so that the tests need no process.
const usage = 'Usage: {{name}} --help\n';

export function run(args) {
  if (args.length === 0 || args.includes('--help')) return { code: 0, output: usage };
  return { code: 2, output: 'Unknown argument: ' + args[0] + '\n' + usage };
}

if (import.meta.main) {
  const { code, output } = run(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(output);
  process.exitCode = code;
}
