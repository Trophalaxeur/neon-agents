// Operator commands on the controller host: `neon trace` reads the state through a read-only handle,
// `neon admin` changes the operator pause and clears a freeze. Neither calls GitHub or a provider.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { backupState } from './backup.js';
import { loadControlConfig, type ControlConfig, type Project } from './config.js';
import { repositoriesOf } from './projects.js';
import { picturesDir } from './report.js';
import { frozenMarker, State } from './state.js';
import { alertsFrom } from './alerts.js';
import { writeJournal } from './trace/export.js';
import { renderRunHtml } from './trace/html.js';
import { listTraces, traceRun } from './trace/projection.js';
import { writeSite } from './trace/site.js';
import { usageDay, usageReport } from './usage.js';

const usage = [
  'neon trace list --config <file> [--repo <name>] [--issue <n>]',
  'neon trace show <run id> --config <file> [--format html|json] [--out <file>]',
  'neon trace site --config <file> --out <dir>',
  'neon trace export --config <file> --out <dir>',
  'neon admin status --config <file>',
  'neon admin pause --config <file> --reason <text>',
  'neon admin resume --config <file> --reason <text>',
  'neon admin alert --config <file> --reason <text>',
  'neon admin note --config <file> --reason <text> [--repo <name>] [--issue <n>]',
  'neon admin backup --config <file> --out <dir> [--keep <n>]',
  'neon admin usage --config <file> [--day <YYYY-MM-DD>] [--mail]',
].join('\n');

function options(argv: string[]) {
  return parseArgs({
    args: argv, allowPositionals: true,
    options: { config: { type: 'string' }, repo: { type: 'string' }, issue: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' }, reason: { type: 'string' },
      keep: { type: 'string' }, day: { type: 'string' }, mail: { type: 'boolean' } },
  });
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function configured(config: string | undefined): ControlConfig {
  if (!config) throw new Error('Missing --config\n' + usage);
  return loadControlConfig(config);
}

function issueOf(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const issue = Number(value);
  if (!Number.isSafeInteger(issue) || issue < 1) throw new Error('--issue must be a positive integer');
  return issue;
}

const fullName = ({ owner, name }: Project) => owner + '/' + name;

/** The repository named by `--repo`, with or without its owner. */
function named(repositories: Project[], name: string): Project {
  const found = repositories.find((project) => project.name === name || fullName(project) === name);
  if (!found) throw new Error('Unknown repository ' + name + '. Neon works in: ' + repositories.map(fullName).join(', '));
  return found;
}

export async function traceCommand(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values, positionals } = options(rest);
  const cfg = configured(values.config);
  const state = new State(cfg.statePath, { readOnly: true });
  try {
    if (command === 'list') {
      const issue = issueOf(values.issue);
      const repositories = repositoriesOf(cfg, state);
      if (issue !== undefined && values.repo === undefined && repositories.length > 1) throw new Error('--issue needs --repo: Neon works in several repositories');
      const wanted = values.repo === undefined ? repositories : [named(repositories, values.repo)];
      print(wanted.map((project) => ({ repo: fullName(project), ...listTraces(state, project.id, issue) })));
    } else if (command === 'show') {
      const runId = positionals[0];
      if (!runId) throw new Error('Missing run id\n' + usage);
      const trace = traceRun(state, runId);
      const format = values.format ?? 'html';
      if (format !== 'html' && format !== 'json') throw new Error('--format must be html or json');
      const output = format === 'html' ? renderRunHtml(trace) : JSON.stringify(trace, null, 2) + '\n';
      if (values.out) writeFileSync(values.out, output, { mode: 0o640 });
      else process.stdout.write(output);
    } else if (command === 'site') {
      if (!values.out) throw new Error('Missing --out\n' + usage);
      const marker = frozenMarker(cfg.statePath);
      const frozen = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : undefined;
      print(writeSite(state, values.out, { repos: new Map(repositoriesOf(cfg, state).map((project) => [project.id, fullName(project)])), picturesFrom: picturesDir(cfg.statePath), frozen }));
    } else if (command === 'export') {
      if (!values.out) throw new Error('Missing --out\n' + usage);
      print(writeJournal(state, values.out, { repos: new Map(repositoriesOf(cfg, state).map((project) => [project.id, fullName(project)])), statePath: cfg.statePath }));
    } else {
      throw new Error('Unknown trace command\n' + usage);
    }
  } finally {
    state.close();
  }
}

export async function adminCommand(argv: string[], now: () => number = Date.now): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = options(rest);
  const cfg = configured(values.config);
  if (command === 'status') {
    const marker = frozenMarker(cfg.statePath);
    const state = new State(cfg.statePath, { readOnly: true });
    try {
      print({ control: state.getControl(), frozen: existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) as unknown : false });
    } finally {
      state.close();
    }
    return;
  }
  if (command === 'backup') {
    const keep = Number(values.keep ?? 48);
    if (!values.out || !Number.isSafeInteger(keep) || keep < 1) throw new Error('backup needs --out, and --keep must be a positive integer\n' + usage);
    print(await backupState(cfg.statePath, values.out, keep, now()));
    return;
  }
  if (command === 'usage') {
    const state = new State(cfg.statePath, { readOnly: true });
    try {
      const { subject, body } = usageReport(state, usageDay(now(), values.day), new Map(repositoriesOf(cfg, state).map(({ id, name }) => [id, name])));
      process.stdout.write(subject + '\n\n' + body + '\n');
      if (values.mail) await alertsFrom(cfg.alerts, (event) => process.stderr.write(event + '\n')).mail(subject, body);
    } finally {
      state.close();
    }
    return;
  }
  if (command !== 'pause' && command !== 'resume' && command !== 'alert' && command !== 'note') throw new Error('Unknown admin command\n' + usage);
  const reason = values.reason?.trim();
  if (!reason) throw new Error('Missing --reason\n' + usage);
  if (command === 'alert') {
    // Called by systemd OnFailure= when a Neon unit fails: the state may be the cause, so it is not opened.
    const alerts = alertsFrom(cfg.alerts, (event) => process.stderr.write(event + '\n'));
    await alerts.heartbeat('down', reason);
    await alerts.mail('failure: ' + reason, reason + '\nSee `journalctl -u neon-controller -u neon-worker` on the Neon host.\n');
    print({ alerted: true });
    return;
  }
  const state = new State(cfg.statePath);
  try {
    const repositories = repositoriesOf(cfg, state);
    // The pause holds every project; the journal keeps it in the stream of the first one.
    const { id } = repositories[0]!;
    if (command === 'note') {
      // What somebody did by hand on the host, for the report of the requests it touched.
      const repoId = values.repo === undefined ? id : named(repositories, values.repo).id;
      const issueNumber = issueOf(values.issue);
      if (issueNumber !== undefined && values.repo === undefined) throw new Error('--issue needs --repo');
      state.appendEvent({ type: 'intervention.recorded', at: now(), actor: 'operator', repoId, issueNumber, data: { reason, ...(values.repo === undefined ? {} : { repo: values.repo }) } });
      print({ recorded: true });
      return;
    }
    if (command === 'pause') {
      print({ changed: state.setPaused(true, now(), 'operator', reason, id) });
      return;
    }
    print(resume(state, cfg.statePath, id, reason, now()));
  } finally {
    state.close();
  }
}

/** Lifts the operator pause and a freeze. The journal write comes first: it proves the state is writable again. */
export function resume(state: State, statePath: string, repoId: number, reason: string, at: number): { changed: boolean; unfrozen: boolean } {
  const marker = frozenMarker(statePath);
  const frozen = existsSync(marker) ? readFileSync(marker, 'utf8') : undefined;
  const changed = state.tx(() => {
    const resumed = state.setPaused(false, at, 'operator', reason, repoId);
    if (frozen !== undefined) {
      state.appendEvent({ type: 'control.resumed', at, actor: 'operator', repoId, data: { reason, cause: 'freeze', frozen } });
    }
    return resumed || frozen !== undefined;
  });
  if (frozen !== undefined) unlinkSync(marker);
  return { changed, unfrozen: frozen !== undefined };
}
