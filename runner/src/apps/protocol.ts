// What the controller asks of the test environment: the service that keeps the applications online, under its own Unix user.
import { z } from 'zod';
import { appSchema, visitSchema, maxVisits } from '../look.js';
import { absolutePath, image, sha } from '../worker/protocol.js';

/** One label of a domain name: the application is served at `https://<name>.<domain>`. */
export const appName = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/);
const target = { name: appName, sha };

export const appsRequestSchema = z.discriminatedUnion('op', [
  /** Puts the archive the controller left as `<name>/<sha>.tar` online, if `visits` work on it with fresh data. `packages`: those of its lock file go with it. */
  z.strictObject({ op: z.literal('deploy'), ...target, app: appSchema, visits: z.array(visitSchema).max(maxVisits), packages: z.literal(true).optional() }),
  z.strictObject({ op: z.literal('status'), ...target }),
]);

const setback = {
  sha,
  reason: z.string().max(500),
  /** The end of what the application printed. */
  log: z.string().max(3000).optional(),
  /** The version that is online instead, with its data as they were. */
  still: sha.optional(),
};

export const deploymentSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('online'), sha }),
  /** The version does not work. */
  z.strictObject({ outcome: z.literal('refused'), ...setback }),
  /** Nothing is known of the version: the environment itself failed. */
  z.strictObject({ outcome: z.literal('failed'), ...setback }),
]);

export const appsResponseSchema = z.union([
  z.strictObject({ ok: z.literal(false), error: z.string().max(1024) }),
  z.strictObject({ ok: z.literal(true), state: z.enum(['missing', 'running']) }),
  z.strictObject({ ok: z.literal(true), state: z.literal('finished'), result: deploymentSchema }),
]);

export const appsConfigSchema = z.strictObject({
  socketPath: absolutePath,
  /** Where the controller leaves the archives. */
  spoolDir: absolutePath,
  /** Releases and data of the applications, private to the service. */
  root: absolutePath,
  /** One directory per application, with the socket the web server reads. */
  socketsDir: absolutePath,
  /** Runs the applications, and the browser that tries them. */
  image,
  /** Outside data an application may show, one directory each. */
  sourcesDir: absolutePath.optional(),
});

export type AppsRequest = z.infer<typeof appsRequestSchema>;
export type AppsResponse = z.infer<typeof appsResponseSchema>;
export type AppsResult = z.infer<typeof deploymentSchema>;
export type AppsConfig = z.infer<typeof appsConfigSchema>;
