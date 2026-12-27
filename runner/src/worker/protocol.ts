import { z } from "zod";
import { appSchema, playReport, shotFile, sourcesSchema, visitsSchema } from "../look.js";
import { readOutputs } from "../outputs.js";
import { packagesKey } from "../packages.js";
import { maxHypotheses } from "../providers/protocol.js";
import { maxPageUrl, maxQuery, maxSearches, searchModes } from "../research.js";
import { reportedTests } from "../test-report.js";

export const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/);
export const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const provider = z.enum(["codex", "claude"]);
const attempt = { runId: identifier, attemptId: identifier };
export const modelLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const tokens = z.number().int().nonnegative().safe();
export const outputId = z.enum(Object.keys(readOutputs) as [keyof typeof readOutputs, ...(keyof typeof readOutputs)[]]);

export const usageSchema = z.strictObject({
  model: modelLabel.optional(),
  effort: modelLabel.optional(),
  scope: z.enum(["thread", "session"]).optional(),
  inputTokens: tokens.optional(),
  cachedInputTokens: tokens.optional(),
  outputTokens: tokens.optional(),
  reasoningOutputTokens: tokens.optional(),
  totalTokens: tokens.optional(),
  quota: z.strictObject({ usedPercent: tokens, windowMinutes: tokens.optional(), resetsAt: tokens.optional(), usedBefore: tokens.optional() }).optional(),
});

export const maxCheckLog = 8000;
/** A picture must fit in one message of the socket. */
export const maxSentPicture = 1024 * 1024;
/** Pictures a read-only role receives with its prompt, as its container sees them. */
export const picturePath = z.string().regex(new RegExp("^/shots/" + shotFile.source.slice(1)));

export const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("start"),
    ...attempt,
    baseSha: sha,
    provider,
    prompt: z.string().min(1).max(128_000),
    resumeId: z.string().min(1).max(128).optional(),
    model: modelLabel.optional(),
    effort: modelLabel.optional(),
    quotaFixture: z.boolean().optional(),
    /** Time the role may take, within the worker's own cap. */
    timeoutMs: z.number().int().min(5000).max(3_600_000).optional(),
    /** Read-only attempt: checkout mounted read-only, the role's structured output instead of a candidate. */
    output: outputId.optional(),
    /** A finished `playStart` attempt of the same run: its pictures go with the prompt. */
    pictures: identifier.optional(),
    /** What a finished `installStart` attempt installed: `node_modules/` of the checkout. */
    packages: packagesKey.optional(),
    sources: sourcesSchema.optional(),
    /** Lets the agent search the web. It then sees nothing of the run: an empty directory, and its prompt. */
    search: z.enum(searchModes).optional(),
  }).refine((value) => value.search === undefined || (value.provider === "codex" && value.output !== undefined && !value.pictures && !value.packages && !value.sources),
    "Only a read-only Codex attempt searches the web, with nothing of the project")
    .refine((value) => value.output === undefined || (!value.quotaFixture && value.resumeId === undefined),
    "A read-only attempt starts a fresh session without the quota fixture")
    .refine((value) => value.pictures === undefined || value.output !== undefined, "Only a read-only attempt receives pictures"),
  z.strictObject({ op: z.literal("verifyStart"), ...attempt, sha }),
  /** One check of the repository contract, on the candidate archive the controller staged for `sha`. `report`: it writes that of its tests in `$NEON_REPORT`. */
  z.strictObject({ op: z.literal("checkStart"), ...attempt, sha, command: z.string().min(1).max(1001).regex(/^[^\x00-\x1f]+$/), report: z.literal(true).optional(), packages: packagesKey.optional() }),
  /**
   * The npm packages of the candidate the controller staged for `sha`, exactly as its lock file says. Without `sha`, those
   * of the checkout: its lock file then follows its manifest, with versions published before that date.
   */
  z.strictObject({ op: z.literal("installStart"), ...attempt, sha: sha.optional(), before: z.iso.date() }),
  /** Visits to the application of the candidate the controller staged for `sha`, in a browser. */
  z.strictObject({ op: z.literal("playStart"), ...attempt, sha, app: appSchema, visits: visitsSchema, packages: packagesKey.optional() }),
  z.strictObject({ op: z.literal("status"), ...attempt }),
  z.strictObject({ op: z.literal("stop"), ...attempt }),
  z.strictObject({ op: z.literal("candidate"), ...attempt }),
  /** One picture of a finished `playStart` attempt, for the report of the request. */
  z.strictObject({ op: z.literal("picture"), ...attempt, file: z.string().regex(shotFile) }),
  z.strictObject({ op: z.literal("reconcile") }),
]);

export const providerResultSchema = z.strictObject({
  outcome: z.enum(["candidate", "install", "needs_input", "blocked", "quota", "retry", "interrupted", "output"]),
  message: z.string().max(8000),
  sessionId: z.string().min(1).max(128).optional(),
  resetAt: z.number().int().positive().optional(),
  usage: usageSchema.optional(),
  searched: z.strictObject({ queries: z.array(z.string().max(maxQuery)).max(maxSearches), pages: z.array(z.string().max(maxPageUrl)).max(maxSearches) }).optional(),
  hypotheses: z.array(z.strictObject({
    choice: z.string().max(300), reason: z.string().max(500), alternatives: z.array(z.string().max(200)).max(3),
  })).max(maxHypotheses).optional(),
  /** Unvalidated structured output of a read-only role: the controller parses it with the role's schema. */
  output: z.record(z.string(), z.unknown()).optional(),
}).refine((value) => (value.outcome === "output") === (value.output !== undefined), "An output goes with outcome output, and only with it");

const verificationResult = z.strictObject({ outcome: z.literal("verification"), sha, passed: z.boolean() });
/** `log` is the end of what the check printed; the controller redacts it before storing it. */
const checkResult = z.strictObject({
  outcome: z.literal("check"), sha, passed: z.boolean(), exitCode: z.number().int(), log: z.string().max(maxCheckLog),
  /** Those its report names, when it was asked for one and wrote it. */
  tests: reportedTests.optional(),
});
const playResult = z.strictObject({ outcome: z.literal("play"), sha, report: playReport });
const packagesResult = z.strictObject({
  outcome: z.literal("packages"),
  /** Without it, npm refused the files, and `log` says why. */
  installed: z.boolean(),
  /** Absent when the files name no package. */
  key: packagesKey.optional(),
  log: z.string().max(maxCheckLog),
});
export const resultSchema = z.union([providerResultSchema, verificationResult, checkResult, playResult, packagesResult]);

export const changeSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  content: z.string().nullable(),
  mode: z.enum(["100644", "100755", "120000", "invalid"]),
  bytes: z.number().int().nonnegative(),
});

export const responseSchema = z.union([
  z.strictObject({ ok: z.literal(false), error: z.string().max(1024) }),
  z.strictObject({ ok: z.literal(true), state: z.literal("missing") }),
  z.strictObject({ ok: z.literal(true), state: z.literal("running") }),
  z.strictObject({ ok: z.literal(true), state: z.literal("finished"), result: resultSchema }),
  z.strictObject({ ok: z.literal(true), files: z.array(changeSchema).max(128) }),
  z.strictObject({ ok: z.literal(true), reconciled: z.literal(true) }),
  z.strictObject({ ok: z.literal(true), picture: z.base64().max(Math.ceil(maxSentPicture / 3) * 4) }),
]);

export const absolutePath = z.string().regex(/^\/[a-zA-Z0-9._/-]+$/).refine((value) =>
  value.split("/").slice(1).every((part) => part !== "" && part !== "." && part !== ".."),
);
export const image = z.string().regex(/^(?:sha256:[a-f0-9]{64}|localhost\/[a-z0-9][a-z0-9_./-]*:[a-zA-Z0-9_.-]+)$/);

export const workerConfigSchema = z.strictObject({
  socketPath: absolutePath,
  spoolDir: absolutePath,
  workRoot: absolutePath,
  codexHome: absolutePath,
  claudeHome: absolutePath,
  image,
  quotaFixtureImage: image.optional(),
  /** Without it, no application is looked at. */
  browserImage: image.optional(),
  /** Outside data the roles and the applications may read, one directory each. */
  sourcesDir: absolutePath.optional(),
  attemptTimeoutMs: z.number().int().min(5000).max(3_600_000),
  /** Concurrent containers per kind; the controller holds the same caps. */
  slots: z.strictObject({
    write: z.number().int().min(1).max(4),
    read: z.number().int().min(1).max(4),
    check: z.number().int().min(1).max(8),
  }).default({ write: 1, read: 1, check: 2 }),
  verifyTimeoutMs: z.number().int().min(1000).max(600_000),
});

export type WorkerRequest = z.infer<typeof requestSchema>;
export type WorkerResponse = z.infer<typeof responseSchema>;
export type WorkerConfig = z.input<typeof workerConfigSchema>;
export type ResolvedWorkerConfig = z.output<typeof workerConfigSchema>;
export type Change = z.infer<typeof changeSchema>;
export type Result = z.infer<typeof resultSchema>;
