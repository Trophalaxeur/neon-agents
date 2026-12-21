import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const path = z.string().refine(isAbsolute, 'Expected an absolute path');
const positiveId = z.number().int().positive().safe();
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
const modelLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);

const projectSchema = z.strictObject({
  owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
  name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/),
  id: positiveId,
  baseRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/)
    .refine((value) => !value.includes('//') && !value.endsWith('/')),
  policySha: sha,
  issueNumbers: z.array(positiveId).min(1).max(10),
  actorIds: z.array(positiveId).min(1).max(20),
  publish: z.boolean().default(false),
  quotaFixtureIssue: positiveId.optional(),
}).refine((project) => project.quotaFixtureIssue === undefined || project.issueNumbers.includes(project.quotaFixtureIssue),
  'The quota fixture must be an allowlisted issue');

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
  projects: z.array(projectSchema).length(1),
  // Model and reasoning effort per provider; unset keeps the provider's default (per-role routing comes with M2).
  models: z.strictObject({
    codex: z.strictObject({ model: modelLabel.optional(), effort: modelLabel.optional() }).optional(),
    claude: z.strictObject({ model: modelLabel.optional() }).optional(),
  }).optional(),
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
});

const safeRelativePath = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]*(?:\.[A-Za-z0-9]+)$/)
  .refine((value) => !value.includes('//'));

export const repoContractSchema = z.strictObject({
  schemaVersion: z.literal(1),
  instructions: safeRelativePath,
  profile: z.literal('poc-docs'),
  verification: z.literal('docs-poc'),
});

export type Project = z.infer<typeof projectSchema>;
export type ControlConfig = z.infer<typeof configSchema>;

export function loadControlConfig(file: string): ControlConfig {
  return configSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}
