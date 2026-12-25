// What it takes to look at a running application: how it starts (from the repository contract), the visits an agent
// writes, and what the browser saw. The player of `worker/player.ts` runs apart, in the browser image, and shares only
// the types of this file.
import { z } from 'zod';

/** One command line, read by the controller from the contract at the approved policy commit. */
export const commandLine = z.string().min(1).max(500).refine((value) => !/[\x00-\x1f]/.test(value), 'One command line');

/** Data from outside the repositories, which the operator lets projects read: a directory at `/sources/<name>`. */
export const sourceName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const sourcesSchema = z.array(sourceName).max(5);

/** How the application of a project runs, from the root of the repository. */
export const appSchema = z.strictObject({
  /** It must listen on `port`, also given as PORT, and keep running. */
  start: commandLine,
  port: z.number().int().min(1024).max(65_535),
  /** The one directory it may write, such as `data/`. Everything else is read-only. */
  data: z.string().max(100).regex(/^(?:[A-Za-z0-9_][A-Za-z0-9_-]*\/)+$/).optional(),
  /** The outside data it shows, read-only. */
  sources: sourcesSchema.optional(),
});

export const stepActions = ['open', 'click', 'type', 'press', 'choose', 'see', 'gone', 'resize', 'show'] as const;
export const maxVisits = 4;
/** Pictures of one visit: those it asks for, then its end. */
export const maxShots = 3;

/** `target`: the path of a page for `open`, a Playwright selector otherwise. `value`: a text, a key, an option or a size. */
const step = z.strictObject({ action: z.enum(stepActions), target: z.string().trim().max(300), value: z.string().max(2000) });

/** What one person does in a row, in a fresh browser. */
export const visitSchema = z.strictObject({ name: z.string().trim().min(1).max(120), steps: z.array(step).min(1).max(25) });
export const visitsSchema = z.array(visitSchema).min(1).max(maxVisits);

export const shotFile = /^[1-9]\d?\.png$/;

export const playReport = z.strictObject({
  /** The application answered on its port. */
  started: z.boolean(),
  /** The end of what it printed. */
  log: z.string().max(4000),
  visits: z.array(z.strictObject({
    name: z.string().max(120),
    steps: z.array(step.extend({ ok: z.boolean(), error: z.string().max(500).optional() })).max(25),
    /** Uncaught errors, errors of the console, and requests that failed. */
    errors: z.array(z.string().max(500)).max(20),
    /** The text of the page at the end. */
    text: z.string().max(3000),
    shots: z.array(z.strictObject({ file: z.string().regex(shotFile), about: z.string().max(200) })).max(maxShots),
  })).max(maxVisits),
});

export type App = z.infer<typeof appSchema>;
export type Visit = z.infer<typeof visitSchema>;
export type PlayReport = z.infer<typeof playReport>;

/** What the player reads on its mount. */
export interface PlayRequest {
  app: App;
  visits: Visit[];
  /** The player reports what it saw before its container is stopped. */
  timeoutMs: number;
}
