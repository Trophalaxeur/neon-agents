// The journal as plain files, for an application that shows how Neon works: an index of the work sessions, one file per
// run and a README.md that describes both. It is meant to be read by other users of the machine, as outside data of a
// project; like every export it only holds what the state redacted, and the prompts redacted when they were kept.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { redact } from '../redact.js';
import { loadPersonas, loadRoles } from '../roles.js';
import { promptPath, type Run, type State } from '../state.js';
import { tokensByAttempt, type Tokens } from '../usage.js';
import { traceRun, type StepCard } from './projection.js';

/** To raise with the format: every file is then written again. */
const journalVersion = 1;

const readme = `# Journal of Neon

What a team of software agents did, session by session. A session is one request of the owner, from the words they wrote
to the end of the work. These files are written again every few minutes while the team works: read them when they are
needed, do not keep a copy. Times are milliseconds since 1970 (UTC). A field without a value is absent.

## index.json

- \`schemaVersion\`, \`generatedAt\`.
- \`agents\`: who is in the team. \`persona\` (first name), \`post\`, \`roles\` (\`name\`, \`summary\`). A persona holds one or more roles.
  Two names of \`runs/\` are not here, since they are programs: the test bench (role \`verifier\`) and the browser (role \`browser\`).
- \`sessions\`, latest first: \`id\`, \`title\`, \`request\` (the words of the owner), \`project\` (repository, once known), \`askedAt\`,
  \`updatedAt\`, \`runs\` (in the order they started).
- each run: \`runId\`, \`profile\`, \`project\`, \`issue\`, \`title\`, \`status\`, \`stage\`, \`createdAt\`, \`updatedAt\`, \`events\` (how many), and for a
  story \`story\` (\`lot\`, \`version\`, \`key\`).
  - \`profile\`: \`desk\` (the request is received and a project is chosen or created), \`prepare\` (the request is cut into stories),
    \`story\` (one story is built, checked and merged), \`report\` (the end of the session is told).
  - \`status\`: \`closed\` is over, \`blocked\` needs somebody, \`waiting_input\`, \`waiting_approval\`, \`waiting_quota\` and \`pr_open\` wait, any
    other one is at work.

## runs/<runId>.json

The fields of the run above, \`session\` (its id), and:

- \`steps\`, in the order they started; some overlap. One step is one turn of an agent or of a program:
  - \`attemptId\`, \`step\`, \`role\`, \`persona\`, \`roleVersion\`, \`provider\`, \`model\`, \`effort\`, \`startedAt\`, \`endedAt\`, \`outcome\`;
  - \`tokens\`: \`fresh\` (read for the first time), \`cached\` (read again), \`written\`;
  - \`received\`: what it started from. \`type\`, \`ref\`, and when another agent made it: \`from\` (its role), \`attemptId\` and \`runId\` of the step
    that made it. **These are the links between agents**, inside a run and from one run to the next;
  - \`prompt\`: the whole text the agent received, up to 120,000 characters. Absent for a program, and for turns older than this field;
  - \`produced\`: its results, each with \`schema\` and \`content\` (JSON, a shape per schema).
- \`questions\` (\`questionId\`, \`text\`, \`answer\`), \`hypotheses\` (choices an agent made alone: \`choice\`, \`reason\`, \`alternatives\`).
- \`effects\`: what was written on GitHub, or refused. \`gates\`: the rules that allowed or refused something, with the reason.
- \`timeline\`: segments of work, wait, queue and publication. \`metrics\`: their sums.
- \`events\`: every event of the run, in order: \`at\`, \`type\`, \`actor\`, \`stepId\`, \`attemptId\`, \`data\`.
`;

const indexSchema = z.object({
  schemaVersion: z.literal(journalVersion),
  sessions: z.array(z.object({ runs: z.array(z.looseObject({ runId: z.string() })) })),
});

function publish(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return;
  const temporary = path + '.tmp';
  writeFileSync(temporary, content);
  chmodSync(temporary, 0o644);
  renameSync(temporary, path);
}

/** The first run of the request a run belongs to: at the front desk, or its first preparation in a project connected by hand. */
function sessionOf(state: State, run: Run): string {
  const asked = (run.requestedBy ? run : state.getRun(state.instructionOf(run)))?.requestedBy;
  let first = asked ? state.getRun(asked.runId) : state.getRun(state.instructionOf(run));
  while (first?.resumedFrom) first = state.getRun(first.resumedFrom);
  return first?.runId ?? run.runId;
}

function entryOf(state: State, run: Run, project: string) {
  return {
    runId: run.runId, profile: run.profile, project, issue: run.issueNumber, title: redact(run.brief.title), status: run.status, stage: run.stage,
    createdAt: run.createdAt, updatedAt: run.updatedAt, events: state.listEvents({ runId: run.runId }).length,
    ...(run.story ? { story: { lot: run.story.lot, version: run.story.version, key: run.story.key } } : {}),
  };
}

/** The step a result comes from. A candidate is named by its commit: the last turn of its author before this step made it. */
function madeBy(state: State, runId: string, step: StepCard, input: StepCard['inputs'][number]): { attemptId: string; runId: string } | undefined {
  if (input.from === undefined) return undefined;
  const found = state.getAttempt(input.ref)
    ?? state.listAttempts(runId).findLast(({ stage, endedAt }) => stage === input.from && endedAt !== undefined && endedAt <= step.startedAt);
  return found && { attemptId: found.attemptId, runId: found.runId };
}

function detailsOf(state: State, statePath: string, runId: string, tokens: ReadonlyMap<string, Tokens>, now: number) {
  const { steps, questions, hypotheses, effects, gates, timeline, metrics, events } = traceRun(state, runId, now);
  const artifacts = state.listArtifacts(runId);
  return {
    // The thread around the steps of a graph is the controller waiting for them.
    steps: steps.filter(({ role }) => !role.endsWith('-graph')).map((step) => {
      const { attemptId, stepId, role, persona, roleVersion, provider, model, effort, startedAt, endedAt, outcome, inputs } = step;
      const kept = promptPath(statePath, attemptId);
      const used = tokens.get(attemptId);
      return {
        attemptId, step: stepId, role, persona, roleVersion, provider, model, effort, startedAt, endedAt, outcome,
        ...(used ? { tokens: { fresh: used.fresh, cached: used.cached, written: used.written } } : {}),
        received: inputs.map((input) => ({ ...input, ...madeBy(state, runId, step, input) })),
        ...(existsSync(kept) ? { prompt: readFileSync(kept, 'utf8') } : {}),
        produced: artifacts.filter((artifact) => artifact.attemptId === attemptId).map(({ schema, content }) => ({ schema, content })),
      };
    }),
    questions, hypotheses, effects, gates, timeline, metrics, events,
  };
}

/** Writes README.md, index.json and runs/<run id>.json; a run that is over and did not change since the last index is left as it is. */
export function writeJournal(state: State, outDir: string, options: { repos: ReadonlyMap<number, string>; statePath: string; now?: number }): { sessions: number; runs: number; written: number } {
  const { repos, statePath, now = Date.now() } = options;
  const runsDir = join(outDir, 'runs');
  mkdirSync(runsDir, { recursive: true });
  for (const dir of [outDir, runsDir]) chmodSync(dir, 0o755);
  const indexPath = join(outDir, 'index.json');
  const previous = existsSync(indexPath) ? indexSchema.safeParse(JSON.parse(readFileSync(indexPath, 'utf8'))).data : undefined;
  const known = new Map(previous?.sessions.flatMap(({ runs }) => runs).map((entry) => [entry.runId, entry]));

  const tokens = tokensByAttempt(state);
  const runs = state.listRuns().filter(({ repoId }) => repos.has(repoId)).sort((a, b) => a.createdAt - b.createdAt);
  const sessions = new Map<string, ReturnType<typeof entryOf>[]>();
  let written = 0;
  for (const run of runs) {
    const entry = entryOf(state, run, repos.get(run.repoId)!);
    const session = sessionOf(state, run);
    sessions.set(session, [...(sessions.get(session) ?? []), entry]);
    const file = join(runsDir, run.runId + '.json');
    if (run.status === 'closed' && existsSync(file) && isDeepStrictEqual(known.get(run.runId), entry)) continue;
    publish(file, JSON.stringify({ schemaVersion: journalVersion, ...entry, session, ...detailsOf(state, statePath, run.runId, tokens, now) }));
    written++;
  }
  const names = new Set(runs.map(({ runId }) => runId + '.json'));
  for (const name of readdirSync(runsDir)) if (!names.has(name)) rmSync(join(runsDir, name));

  const roles = loadRoles();
  publish(join(outDir, 'README.md'), readme);
  // Last, so that every run it names is there.
  publish(indexPath, JSON.stringify({
    schemaVersion: journalVersion, generatedAt: now,
    agents: Object.entries(loadPersonas()).map(([persona, { post, skills }]) => ({
      persona, post, roles: skills.map((name) => ({ name, summary: roles.get(name)?.header.summary })),
    })),
    sessions: [...sessions].map(([id, entries]) => {
      const { brief, createdAt } = state.getRun(id)!;
      return {
        id, title: redact(brief.title), request: redact(brief.body), project: entries.find(({ profile }) => profile !== 'desk' && profile !== 'report')?.project,
        askedAt: createdAt, updatedAt: Math.max(...entries.map(({ updatedAt }) => updatedAt)), runs: entries,
      };
    }).sort((a, b) => b.askedAt - a.askedAt),
  }));
  return { sessions: sessions.size, runs: runs.length, written };
}
