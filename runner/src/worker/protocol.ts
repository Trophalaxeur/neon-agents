import { z } from "zod";

export const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/);
export const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const provider = z.enum(["codex", "claude"]);
const attempt = { runId: identifier, attemptId: identifier };
export const modelLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const tokens = z.number().int().nonnegative().safe();

export const usageSchema = z.strictObject({
  model: modelLabel.optional(),
  effort: modelLabel.optional(),
  scope: z.enum(["thread", "session"]).optional(),
  inputTokens: tokens.optional(),
  cachedInputTokens: tokens.optional(),
  outputTokens: tokens.optional(),
  reasoningOutputTokens: tokens.optional(),
  totalTokens: tokens.optional(),
});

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
  }),
  z.strictObject({ op: z.literal("verifyStart"), ...attempt, sha }),
  z.strictObject({ op: z.literal("status"), ...attempt }),
  z.strictObject({ op: z.literal("stop"), ...attempt }),
  z.strictObject({ op: z.literal("candidate"), ...attempt }),
  z.strictObject({ op: z.literal("reconcile") }),
]);

export const providerResultSchema = z.strictObject({
  outcome: z.enum(["candidate", "needs_input", "blocked", "quota", "retry", "interrupted"]),
  message: z.string().max(8000),
  sessionId: z.string().min(1).max(128).optional(),
  resetAt: z.number().int().positive().optional(),
  usage: usageSchema.optional(),
  hypotheses: z.array(z.strictObject({
    choice: z.string().max(300), reason: z.string().max(500), alternatives: z.array(z.string().max(200)).max(3),
  })).max(5).optional(),
});

const verificationResult = z.strictObject({ outcome: z.literal("verification"), sha, passed: z.boolean() });
export const resultSchema = z.union([providerResultSchema, verificationResult]);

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
]);

const absolutePath = z.string().regex(/^\/[a-zA-Z0-9._/-]+$/).refine((value) =>
  value.split("/").slice(1).every((part) => part !== "" && part !== "." && part !== ".."),
);
const image = z.string().regex(/^(?:sha256:[a-f0-9]{64}|localhost\/[a-z0-9][a-z0-9_./-]*:[a-zA-Z0-9_.-]+)$/);

export const workerConfigSchema = z.strictObject({
  socketPath: absolutePath,
  spoolDir: absolutePath,
  workRoot: absolutePath,
  codexHome: absolutePath,
  claudeHome: absolutePath,
  image,
  quotaFixtureImage: image.optional(),
  attemptTimeoutMs: z.number().int().min(5000).max(3_600_000),
  verifyTimeoutMs: z.number().int().min(1000).max(600_000),
});

export type WorkerRequest = z.infer<typeof requestSchema>;
export type WorkerResponse = z.infer<typeof responseSchema>;
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type Change = z.infer<typeof changeSchema>;
export type Result = z.infer<typeof resultSchema>;
