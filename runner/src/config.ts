import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { appSchema, commandLine, sourceName } from './look.js';
import { searchModes } from './research.js';

const path = z.string().refine(isAbsolute, 'Expected an absolute path');
const positiveId = z.number().int().positive().safe();
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
const modelLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
/** A lot names a directory of branches, `neon/<lot>/…`: it cannot be a branch Neon already uses. */
export const lotName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)
  .refine((value) => value !== 'integration' && !/^issue-\d+$/.test(value), 'Reserved for a Neon branch');
export const roleName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const labelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._ -]{0,49}$/);
/** A repository path: a file, or a directory prefix ending with `/`. Never absolute, never `..`. */
export const repoPath = z.string().max(200)
  .regex(/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*(?:[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/)
  .refine((value) => value.length > 0 && !value.split('/').some((part) => part === '..' || part === '.'), 'Invalid repository path');
/**
 * A path an agent may name to be read: any name a file can have, hidden ones such as `.neon/config.json` included, inside the
 * repository and outside `.git`. What is written keeps to `repoPath`.
 */
export const citedPath = z.string().min(1).max(300).regex(/^[^\x00-\x1f\x7f]*$/)
  .refine((value) => value.split('/').every((part) => !['', '.', '..', '.git'].includes(part.toLowerCase())), 'Invalid cited path');
/** One label of a domain name, for the application of a project. */
export function appNameOf(project: { name: string }): string {
  return project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '');
}
export const profileName = z.enum(['prepare-backlog', 'fix', 'story']);

export const budgetsSchema = z.strictObject({
  /** Issues created for one lot. */
  issuesPerLot: z.number().int().min(1).max(50).default(3),
  /** Issues created for the repository in a rolling 24 hours. */
  issuesPer24h: z.number().int().min(1).max(200).default(10),
  /** Created plus updated issues in one lot. */
  targetsPerLot: z.number().int().min(1).max(50).default(3),
  prPerStory: z.number().int().min(1).max(3).default(1),
  fixCycles: z.number().int().min(0).max(5).default(2),
  /** What one instruction may lead an autonomous project to: beyond it, the maintainer approves. */
  lotsPerInstruction: z.number().int().min(1).max(20).default(3),
  storiesPerInstruction: z.number().int().min(1).max(100).default(9),
});

function defaultLot(issueNumber: number): string {
  return 'lot-' + issueNumber;
}

export const projectSchema = z.strictObject({
  owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
  name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/),
  id: positiveId,
  baseRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/)
    .refine((value) => !value.includes('//') && !value.endsWith('/')),
  policySha: sha,
  /** POC flow: one issue, one documentation PR. Empty for a project driven by lots, where any issue can steer one. */
  issueNumbers: z.array(positiveId).max(10).default([]),
  actorIds: z.array(positiveId).min(1).max(20),
  publish: z.boolean().default(false),
  quotaFixtureIssue: positiveId.optional(),
  /** Names for the lots of some issues; without one, issue 12 steers `lot-12`. Beside POC issues, only these steer a lot. */
  steeringIssues: z.array(z.strictObject({ number: positiveId, lot: lotName })).max(10).default([]),
  profiles: z.array(profileName).min(1).default(['prepare-backlog', 'fix', 'story']),
  /** `autonomous`: Neon approves, answers, merges and promotes by itself, and leaves the critical decisions to the maintainer. */
  autonomy: z.enum(['supervised', 'autonomous']).default('supervised'),
  /** Requests may have facts looked up on the web, when this Neon searches it (`research`). The questions leave the house. */
  research: z.boolean().default(false),
  /** Operator bound on what Neon may write in this repository, intersected with the repository contract. */
  writePaths: z.array(repoPath).min(1).max(32).default(['docs/']),
  budgets: budgetsSchema.default(budgetsSchema.parse({})),
}).refine((project) => project.quotaFixtureIssue === undefined || project.issueNumbers.includes(project.quotaFixtureIssue),
  'The quota fixture must be an allowlisted issue')
  .refine((project) => project.steeringIssues.every((item) => !project.issueNumbers.includes(item.number)),
    'A steering issue cannot also be a POC issue')
  .refine((project) => new Set(project.steeringIssues.map((item) => item.number)).size === project.steeringIssues.length
    && new Set(project.steeringIssues.map((item) => item.lot)).size === project.steeringIssues.length,
  'Steering issues and their lots must be unique')
  .refine((project) => project.steeringIssues.every((item) => !/^lot-\d+$/.test(item.lot) || item.lot === defaultLot(item.number)),
    'A lot named after an issue number belongs to that issue')
  .refine((project) => project.autonomy === 'supervised' || project.issueNumbers.length === 0, 'An autonomous project is driven by lots only: any of its issues may steer one');

/** The private repository where each issue is one instruction: Neon finds or creates the project it is about, and reports there. */
const frontDeskSchema = z.strictObject({
  owner: projectSchema.shape.owner,
  name: projectSchema.shape.name,
  id: positiveId,
  actorIds: projectSchema.shape.actorIds,
  /** Repositories Neon may create in a rolling 24 hours, under the same owner. */
  projectsPer24h: z.number().int().min(1).max(20).default(3),
});

// sim and hybrid both talk to the simulated GitHub; they differ by the worker image (scripted or real providers).
const configSchema = z.strictObject({
  mode: z.enum(['sim', 'hybrid', 'live']).default('live'),
  simPath: path.optional(),
  statePath: path,
  spoolPath: path,
  workspacePath: path,
  workerSocket: path,
  appId: positiveId.optional(),
  installationId: positiveId.optional(),
  privateKeyPath: path.optional(),
  pollMs: z.number().int().min(5000).max(300000).default(45000),
  /** Repositories the operator opens to Neon by hand. Those it creates for a request are in its state. */
  projects: z.array(projectSchema).max(5).default([]),
  frontDesk: frontDeskSchema.optional(),
  // Model and reasoning effort per provider; used where a role's route leaves them unset; unset here too keeps the provider's default.
  models: z.strictObject({
    codex: z.strictObject({ model: modelLabel.optional(), effort: modelLabel.optional() }).optional(),
    claude: z.strictObject({ model: modelLabel.optional() }).optional(),
  }).optional(),
  /** Models a role or a project may select; unset allows any. The subscription decides what exists. */
  allowedModels: z.strictObject({
    codex: z.array(modelLabel).max(20).optional(),
    claude: z.array(modelLabel).max(20).optional(),
  }).optional(),
  /** Concurrent worker attempts per kind: dev turns write, agent reviews read, project checks run. */
  workerSlots: z.strictObject({
    write: z.number().int().min(1).max(2).default(1),
    read: z.number().int().min(1).max(4).default(1),
    check: z.number().int().min(1).max(4).default(2),
  }).default({ write: 1, read: 1, check: 2 }),
  /** The test environment, a service apart: what the base branch of a project holds is online at `https://<project>.<domain>`. */
  apps: z.strictObject({ socket: path, spoolPath: path, domain: z.string().max(200).regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/) }).optional(),
  /** Data from outside the repositories that projects may read, at `/sources/<name>`; the services know where each one is. */
  sources: z.array(z.strictObject({ name: sourceName, description: z.string().min(1).max(500) })).max(10)
    .refine((sources) => new Set(sources.map(({ name }) => name)).size === sources.length, 'Source names must be unique').default([]),
  /** Looking facts up on the web, for the projects that allow it and those Neon creates. */
  research: z.strictObject({
    mode: z.enum(searchModes).default('live'),
    /** Names and words no question may take out of the house, whatever their case and accents. */
    privateWords: z.array(z.string().trim().min(2).max(100)).max(100).default([]),
  }).optional(),
  /** Where the dashboard is served, for the links of the reports. */
  dashboardUrl: z.url({ protocol: /^https$/ }).optional(),
  // Uptime Kuma push monitor (the URL holds its token) and msmtp heads-up mails.
  alerts: z.strictObject({
    kumaPushUrl: z.url({ protocol: /^https?$/ }).optional(),
    mail: z.strictObject({ from: z.email(), to: z.email(), msmtp: path.optional() }).optional(),
  }).optional(),
}).superRefine((config, context) => {
  if (config.mode === 'live' && (config.appId === undefined || config.installationId === undefined || config.privateKeyPath === undefined)) {
    context.addIssue({ code: 'custom', message: 'live mode requires appId, installationId and privateKeyPath' });
  }
  if (config.mode !== 'live' && config.simPath === undefined) {
    context.addIssue({ code: 'custom', message: 'sim and hybrid modes require simPath' });
  }
  const ids = [...config.projects, ...(config.frontDesk ? [config.frontDesk] : [])].map(({ id }) => id);
  if (!ids.length) context.addIssue({ code: 'custom', message: 'Neon needs a project or a front desk' });
  if (new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', message: 'Project ids must be unique' });
  if (config.apps && new Set(config.projects.map(appNameOf)).size !== config.projects.length) {
    context.addIssue({ code: 'custom', message: 'Two projects would have the same address in the test environment' });
  }
});

const safeRelativePath = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]*(?:\.[A-Za-z0-9]+)$/)
  .refine((value) => !value.includes('//'));

export const repoContractSchema = z.strictObject({
  schemaVersion: z.literal(1),
  instructions: safeRelativePath,
  profile: z.literal('poc-docs'),
  verification: z.literal('docs-poc'),
});

const checkSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  run: commandLine,
  blocking: z.boolean().default(true),
  /**
   * What makes this command write the JUnit report of its tests in the file `$NEON_REPORT`, in the checks of Neon only: options
   * for the end of `run`, or `NAME=value` for the whole of it. The tests that ran on the base and on the candidate are then
   * compared by name. The command runs them once: a second report is written over the first.
   */
  report: commandLine.optional(),
});

const routeOverride = z.strictObject({
  provider: z.enum(['codex', 'claude']).optional(),
  model: modelLabel.optional(),
  effort: modelLabel.optional(),
});

/** `.neon/config.json` v2, read at the approved policy commit: what the agents read, may write and must pass. */
export const repoContractV2Schema = z.strictObject({
  schemaVersion: z.literal(2),
  refs: z.strictObject({
    spec: z.array(repoPath).min(1).max(20),
    code: z.array(repoPath).max(20).default([]),
  }),
  stories: z.discriminatedUnion('source', [
    z.strictObject({ source: z.literal('markdown') }),
    z.strictObject({ source: z.literal('issues'), label: labelName }),
    z.strictObject({ source: z.literal('bmad'), path: repoPath }),
  ]),
  checks: z.array(checkSchema).max(10).default([]),
  writePaths: z.array(repoPath).min(1).max(32),
  fixtures: z.array(repoPath).max(20).default([]),
  /** Project roles under `.neon/roles/<name>/ROLE.md`; each extends the built-in role of the same name. */
  roles: z.array(roleName).max(10).default([]),
  /** Stories whose PR waits for the maintainer's merge before Neon merges on its own. */
  calibration: z.number().int().min(0).max(10).default(3),
  /** Review of each candidate against its criteria, by a fresh session that never saw the dev turn. */
  qa: z.boolean().default(true),
  /** Stories may add npm packages: Neon installs them, and writes the lock file that names them. */
  packages: z.literal('npm').optional(),
  /** How the application runs, when the project is one: each candidate is then used in a browser before it is merged. */
  app: appSchema.optional(),
  /** What only the maintainer may let through: an issue (`#12`), a document, or one heading of it (`docs/plan.md#release`). */
  humanStops: z.array(z.string().max(300).regex(/^(?:#[1-9]\d{0,8}|[A-Za-z0-9_][A-Za-z0-9_./-]*(?:#\S+)?)$/)).max(50).default([]),
  /** Per-role route, bounded by the operator's allowed models. */
  models: z.record(roleName, routeOverride).default({}),
}).refine((contract) => new Set(contract.checks.map((check) => check.name)).size === contract.checks.length,
  'Check names must be unique');

export type Project = z.infer<typeof projectSchema>;
export type FrontDesk = z.infer<typeof frontDeskSchema>;
export type RepoContractV2 = z.infer<typeof repoContractV2Schema>;
export type Check = z.infer<typeof checkSchema>;
export type RouteOverride = z.infer<typeof routeOverride>;
export type ControlConfig = z.infer<typeof configSchema>;

/** Whether lots drive the project: only a project that lists POC issues, and names no lot, has none. */
export function usesLots(project: Project): boolean {
  return project.issueNumbers.length === 0 || project.steeringIssues.length > 0;
}

/** The lot an issue steers: `/neon start` there prepares it, and all its commands live there. */
export function steeringLot(project: Project, issueNumber: number): Project['steeringIssues'][number] | undefined {
  const named = project.steeringIssues.find((item) => item.number === issueNumber);
  return named ?? (project.issueNumbers.length === 0 ? { number: issueNumber, lot: defaultLot(issueNumber) } : undefined);
}

/** Whether a request of a project may have facts looked up on the web. */
export function mayResearch(cfg: ControlConfig, project: Project): boolean {
  return cfg.research !== undefined && project.research;
}

export function isAutonomous(project: Project | undefined): boolean {
  return project?.autonomy === 'autonomous';
}

/** Whether Neon reads the commands posted on an issue. */
export function followsIssue(project: Project, issueNumber: number): boolean {
  return project.issueNumbers.includes(issueNumber) || steeringLot(project, issueNumber) !== undefined;
}

export function parseControlConfig(input: unknown): ControlConfig {
  return configSchema.parse(input);
}

export function loadControlConfig(file: string): ControlConfig {
  return parseControlConfig(JSON.parse(readFileSync(file, 'utf8')));
}
