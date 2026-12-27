// `neon sim <command>`: drive the simulated GitHub as the maintainer would, inspect it, or run scenarios.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SimulatedGithub, simFaults } from '../github-sim.js';
import { fixturesDir, loadScenarios, runScenario } from './scenario.js';

const usage = [
  'neon sim init --dir <dir> --owner <owner> --name <name> --id <repo id> [--seed <dir>]',
  'neon sim issue --dir <dir> --title <title> --body <body>',
  'neon sim comment --dir <dir> --issue <n> --author <user id> --body <body>',
  'neon sim merge --dir <dir> --pr <n> [--squash]',
  'neon sim close --dir <dir> --issue <n>',
  'neon sim edit --dir <dir> --issue <n> [--title <title>] [--body <body>]',
  'neon sim commit --dir <dir> --branch <branch> --path <file> --body <content>',
  'neon sim fault --dir <dir> --kind ' + simFaults.join('|'),
  'neon sim show --dir <dir>',
  'neon sim run [scenario.yaml|directory ...] [--verbose]',
].join('\n');

const scenariosDir = fileURLToPath(new URL('../../../test/scenarios/', import.meta.url));

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error('Missing --' + name + '\n' + usage);
  return value;
}

function positive(value: string | undefined, name: string): number {
  const number = Number(required(value, name));
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('--' + name + ' must be a positive integer');
  return number;
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export async function simCommand(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: command === 'run',
    options: {
      dir: { type: 'string' }, seed: { type: 'string' }, owner: { type: 'string' }, name: { type: 'string' },
      id: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, issue: { type: 'string' },
      author: { type: 'string' }, pr: { type: 'string' }, branch: { type: 'string' }, path: { type: 'string' }, squash: { type: 'boolean' }, kind: { type: 'string' },
      verbose: { type: 'boolean' },
    },
  });

  if (command === 'run') {
    let failed = 0;
    for (const scenario of loadScenarios(positionals.length ? positionals : [scenariosDir])) {
      const report = await runScenario(scenario);
      if (!report.passed) failed++;
      print(values.verbose || !report.passed ? report : { id: report.id, passed: report.passed, ticks: report.ticks });
    }
    if (failed) process.exitCode = 1;
    return;
  }

  const dir = required(values.dir, 'dir');
  if (command === 'init') {
    const repo = { owner: required(values.owner, 'owner'), name: required(values.name, 'name'), id: positive(values.id, 'id') };
    print({ baseSha: SimulatedGithub.init(dir, repo, values.seed ?? join(fixturesDir, 'recette')) });
    return;
  }
  const gh = new SimulatedGithub(dir);
  try {
    switch (command) {
      case 'issue':
        print({ number: gh.createIssue(required(values.title, 'title'), required(values.body, 'body')) });
        break;
      case 'comment':
        print(gh.comment(positive(values.issue, 'issue'), positive(values.author, 'author'), required(values.body, 'body')));
        break;
      case 'merge':
        print({ mergeSha: gh.merge(positive(values.pr, 'pr'), values.squash === true) });
        break;
      case 'close': {
        const number = positive(values.issue, 'issue');
        gh.closeIssue(number);
        print({ closed: number });
        break;
      }
      case 'edit': {
        const number = positive(values.issue, 'issue');
        if (values.title === undefined && values.body === undefined) throw new Error('Give --title or --body\n' + usage);
        gh.editIssue(number, { title: values.title, body: values.body });
        print({ edited: number });
        break;
      }
      case 'commit':
        print({ sha: gh.commitFile(required(values.branch, 'branch'), required(values.path, 'path'), required(values.body, 'body')) });
        break;
      case 'fault': {
        const kind = simFaults.find((item) => item === values.kind);
        if (!kind) throw new Error('--kind must be one of ' + simFaults.join(', '));
        gh.armFault(kind);
        print({ armed: kind });
        break;
      }
      case 'show':
        print(gh.snapshot());
        break;
      default:
        throw new Error('Unknown sim command\n' + usage);
    }
  } finally {
    gh.close();
  }
}
