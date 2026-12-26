import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { outputJsonSchemas, type ReadOutputId } from '../outputs.js';
import type { Searched, SearchMode } from '../research.js';

export type ProviderRequest = {
  provider: 'codex' | 'claude';
  prompt: string;
  cwd: string;
  resumeId?: string;
  /** Unset: the provider's configured default, reported back in `usage` when the CLI exposes it. */
  model?: string;
  effort?: string;
  timeoutMs?: number;
  /** Read-only role: no write sandbox, and its structured output instead of the dev envelope. */
  output?: ReadOutputId;
  /** Lets the agent search the web, at the provider; it then has no other tool. */
  search?: SearchMode;
  /** Pictures to look at, by absolute path, in the order the prompt lists them. */
  pictures?: string[];
};

/** What the provider CLI reported. Codex token counts are the thread's running total. */
export type ProviderUsage = {
  model?: string;
  effort?: string;
  scope?: 'thread' | 'session';
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  /** The longest quota window of the subscription after the turn, shared with every other use of the account. */
  quota?: { usedPercent: number; windowMinutes?: number; resetsAt?: number; /** The same window as the turn began. */ usedBefore?: number };
};

/** An assumption the agent made where the task did not settle the choice. */
export type Hypothesis = { choice: string; reason: string; alternatives: string[] };

export type ProviderResult = {
  /** `install`: dev wants the npm packages its manifest names before it goes on. */
  outcome: 'candidate' | 'install' | 'needs_input' | 'blocked' | 'quota' | 'retry' | 'interrupted' | 'output';
  message: string;
  sessionId?: string;
  resetAt?: number;
  usage?: ProviderUsage;
  hypotheses?: Hypothesis[];
  /** Structured output of a read-only role, validated by the controller against the role's schema. */
  output?: JsonObject;
  /** Set for an agent that may search the web. */
  searched?: Searched;
};

export function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function label(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value) ? value : undefined;
}

export type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

export function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value) ? value : undefined;
}

export function timestampMs(seconds: unknown): number | undefined {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  if (seconds > 8_640_000_000_000) return undefined;
  return seconds * 1000;
}

const outcomes = ['candidate', 'install', 'needs_input', 'blocked'] as const;
/** Cut, never refused: an answer too long, or that lists one choice too many, must not throw away the work it tells. */
const cut = (max: number) => z.string().trim().min(1).transform((text) => text.slice(0, max));
export const maxHypotheses = 20;
const hypothesis = z.strictObject({
  choice: cut(300),
  reason: cut(500),
  alternatives: z.array(z.string().trim()).transform((texts) => texts.filter(Boolean).slice(0, 3).map((text) => text.slice(0, 200))),
});
const modelResult = z.strictObject({
  outcome: z.enum(outcomes),
  message: cut(2000),
  // Required in the schema sent to the model; tolerated as absent from older scripted providers.
  hypotheses: z.array(hypothesis).default([]).transform((list) => list.slice(0, maxHypotheses)),
});

// Strict structured output: every property is required and no other is allowed.
export const outputSchema = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: [...outcomes] },
    message: { type: 'string' },
    hypotheses: {
      type: 'array',
      items: {
        type: 'object',
        properties: { choice: { type: 'string' }, reason: { type: 'string' }, alternatives: { type: 'array', items: { type: 'string' } } },
        required: ['choice', 'reason', 'alternatives'],
        additionalProperties: false,
      },
    },
  },
  required: ['outcome', 'message', 'hypotheses'],
  additionalProperties: false,
};

export function schemaFor(request: Pick<ProviderRequest, 'output'>): Record<string, unknown> {
  return request.output ? outputJsonSchemas[request.output] : outputSchema;
}

/** An answer nobody can read is worth another try: the edits stay in the checkout. */
const unreadable: ProviderResult = { outcome: 'retry', message: 'Provider returned an invalid structured result.' };

export function structuredResult(value: unknown, output?: ReadOutputId): ProviderResult {
  if (output) {
    const parsed = object(value);
    return parsed ? { outcome: 'output', message: '', output: parsed } : unreadable;
  }
  const parsed = modelResult.safeParse(value);
  if (!parsed.success) return unreadable;
  const { hypotheses, ...result } = parsed.data;
  return hypotheses.length ? { ...result, hypotheses } : result;
}

export class ProtocolFailure extends Error {
  constructor(readonly outcome: 'blocked' | 'retry' | 'interrupted', message: string) {
    super(message);
  }
}

function nativeEnvironment(source: NodeJS.ProcessEnv, binary: 'codex' | 'claude'): NodeJS.ProcessEnv {
  // Only runtime paths are passed. Provider credentials come from the mounted native login store.
  const nativeHome = binary === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
  const names = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', nativeHome, 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
  const result: NodeJS.ProcessEnv = {};
  for (const name of names) if (source[name] !== undefined) result[name] = source[name];
  result.HOME ??= '/tmp';
  result.PATH ??= '/usr/local/bin:/usr/bin:/bin';
  return result;
}

export function launch(binary: 'codex' | 'claude', args: string[], cwd: string, timeoutMs = 10 * 60_000) {
  const child = spawn(binary, args, { cwd, env: nativeEnvironment(process.env, binary), stdio: 'pipe' });
  let spawnFailed = false;
  let timedOut = false;
  child.stderr.resume();
  // A process may close stdin while a final error is still on stdout.
  child.stdin.on('error', () => {});
  child.once('error', () => { spawnFailed = true; });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  timer.unref();
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnFailed: boolean; timedOut: boolean }>(resolve => {
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, spawnFailed, timedOut });
    });
  });
  return { child, closed };
}

export async function closeProvider(process: ReturnType<typeof launch>) {
  process.child.stdin.end();
  // The App Server normally exits when its transport closes. Always reap it before handing off.
  let stoppedByAdapter = false;
  const timer = setTimeout(() => { stoppedByAdapter = process.child.kill('SIGKILL'); }, 3000);
  timer.unref();
  try {
    return { ...await process.closed, stoppedByAdapter };
  } finally {
    clearTimeout(timer);
  }
}

const maxLine = 512 * 1024;
const maxOutput = 8 * 1024 * 1024;

export function decodeObject(source: string): JsonObject | undefined {
  try {
    return object(JSON.parse(source));
  } catch {
    return undefined;
  }
}

export async function* jsonEvents(stream: Readable): AsyncGenerator<JsonObject> {
  let pending = Buffer.alloc(0);
  let bytes = 0;
  for await (const data of stream) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array);
    bytes += chunk.length;
    if (bytes > maxOutput) throw new ProtocolFailure('blocked', 'Provider output exceeded its size limit.');
    let start = 0;
    let newline = chunk.indexOf(10);
    while (newline !== -1) {
      if (pending.length + newline - start > maxLine) throw new ProtocolFailure('blocked', 'Provider event exceeded its size limit.');
      const line = Buffer.concat([pending, chunk.subarray(start, newline)]).toString('utf8').trim();
      pending = Buffer.alloc(0);
      if (line) {
        const event = decodeObject(line);
        if (!event) throw new ProtocolFailure('blocked', 'Provider returned an invalid JSON event.');
        yield event;
      }
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (pending.length + chunk.length - start > maxLine) throw new ProtocolFailure('blocked', 'Provider event exceeded its size limit.');
    pending = Buffer.concat([pending, chunk.subarray(start)]);
  }
  if (pending.toString('utf8').trim()) throw new ProtocolFailure('interrupted', 'Provider exited with an incomplete event.');
}

export function failureResult(error: unknown): ProviderResult {
  return error instanceof ProtocolFailure
    ? { outcome: error.outcome, message: error.message }
    : { outcome: 'blocked', message: 'Provider could not be started or its protocol was invalid.' };
}
