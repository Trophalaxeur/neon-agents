import { join } from 'node:path';
import {
  closeProvider, count, decodeObject, failureResult, identifier, jsonEvents, label, launch, object,
  ProtocolFailure, schemaFor, structuredResult, timestampMs,
  type JsonObject, type ProviderRequest, type ProviderResult, type ProviderUsage,
} from './protocol.js';

// The stream-json result reports the invocation's usage; effort is not selectable here.
function claudeUsage(terminal: JsonObject, model?: string): ProviderUsage | undefined {
  const usage = object(terminal.usage);
  const models = Object.keys(object(terminal.modelUsage) ?? {});
  const reported: ProviderUsage = {
    model: label(model ?? (models.length === 1 ? models[0] : undefined)), scope: 'session',
    inputTokens: count(usage?.input_tokens), cachedInputTokens: count(usage?.cache_read_input_tokens),
    outputTokens: count(usage?.output_tokens),
  };
  const defined = Object.fromEntries(Object.entries(reported).filter(([, value]) => value !== undefined));
  return Object.keys(defined).length > 1 ? defined : undefined;
}

function claudeArgs(request: ProviderRequest): string[] {
  const { resumeId, model } = request;
  const readOnly = request.output !== undefined;
  const config = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME ?? '/tmp', '.claude');
  const settings = {
    permissions: { deny: ['Read(./.git/**)', `Read(/${config}/**)`, `Edit(/${config}/**)`] },
    sandbox: { enabled: true, allowUnsandboxedCommands: false },
  };
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(schemaFor(request)),
    '--restricted', '--safe-mode', '--permission-mode', 'dontAsk',
    // A read-only role gets no write tool at all; the checkout is also mounted read-only.
    '--tools', readOnly ? 'Read,Glob,Grep,StructuredOutput' : 'Read,Glob,Grep,Edit,Write,StructuredOutput',
    // Both Write and Edit match the file scope in an Edit(path) permission rule.
    '--allowedTools', readOnly ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit(./docs/neon-poc/**)',
    '--disallowedTools', 'mcp__*', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', JSON.stringify(settings), '--max-turns', '12',
    ...(resumeId ? ['--resume', resumeId] : []),
    ...(model ? ['--model', model] : []),
  ];
}

async function assertNativeLogin(): Promise<void> {
  const process = launch('claude', ['auth', 'status'], '/tmp', 10_000);
  process.child.stdin.end();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const data of process.child.stdout) {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array);
      bytes += chunk.length;
      if (bytes > 32_768) throw new ProtocolFailure('blocked', 'Claude authentication status output exceeded its size limit.');
      chunks.push(chunk);
    }
  } finally {
    const status = await closeProvider(process);
    if (status.code !== 0) throw new ProtocolFailure('blocked', 'Claude native login is unavailable.');
  }
  const account = decodeObject(Buffer.concat(chunks).toString('utf8'));
  if (account?.loggedIn !== true || account.authMethod !== 'claude.ai') {
    throw new ProtocolFailure('blocked', 'Claude requires a native claude.ai subscription login.');
  }
}

type ClaudeSignals = { quota?: JsonObject; assistantError?: unknown; lastRetryStatus?: unknown };

function failedClaudeTurn(signals: ClaudeSignals | undefined): ProviderResult {
  if (signals?.quota) {
    const resetAt = timestampMs(signals.quota.resetsAt);
    return { outcome: 'quota', message: 'Claude subscription usage limit reached.', ...(resetAt === undefined ? {} : { resetAt }) };
  }
  const status = signals?.lastRetryStatus;
  const error = signals?.assistantError;
  if (['rate_limit', 'overloaded', 'server_error'].includes(String(error)) || (
    error === undefined && (status === null || status === 408 || status === 429 || (typeof status === 'number' && status >= 500))
  )) {
    return { outcome: 'retry', message: 'Claude reported a temporary network or upstream failure.' };
  }
  return { outcome: 'blocked', message: 'Claude turn failed. Check native login, permissions and provider configuration.' };
}

function recordClaudeSignal(event: JsonObject, signals: ClaudeSignals): void {
  if (event.type === 'rate_limit_event') {
    const rateLimit = object(event.rate_limit_info);
    if (rateLimit?.status === 'rejected') signals.quota = rateLimit;
    if (rateLimit?.status === 'allowed' || rateLimit?.status === 'allowed_warning') delete signals.quota;
  } else if (event.type === 'assistant') {
    signals.assistantError = event.error;
    if (event.error === undefined) delete signals.lastRetryStatus;
  } else if (event.type === 'system' && event.subtype === 'api_retry') {
    signals.lastRetryStatus = event.error_status;
  }
}

function assertRestrictedSession(event: JsonObject): void {
  if (event.type !== 'system') return;
  if (event.subtype === 'init') {
    for (const list of [event.mcp_servers, event.plugins]) {
      if (Array.isArray(list) && list.length > 0) throw new ProtocolFailure('blocked', 'Unexpected Claude plugin or MCP configuration.');
    }
  }
  if (event.subtype === 'hook_started') throw new ProtocolFailure('blocked', 'Unexpected Claude hook configuration.');
}

export async function runClaude(request: ProviderRequest): Promise<ProviderResult> {
  if (request.search) return { outcome: 'blocked', message: 'The Claude adapter does not search the web.' };
  if (request.pictures?.length) return { outcome: 'blocked', message: 'The Claude adapter does not send pictures.' };
  try {
    await assertNativeLogin();
  } catch (error) {
    return failureResult(error);
  }
  const process = launch('claude', claudeArgs(request), request.cwd, request.timeoutMs);
  process.child.stdin.end(request.prompt);
  let terminal: JsonObject | undefined;
  const signalsBySession = new Map<string, ClaudeSignals>();
  try {
    for await (const event of jsonEvents(process.child.stdout)) {
      assertRestrictedSession(event);
      const sessionId = identifier(event.session_id);
      if (event.type === 'result') {
        if (terminal || !sessionId || (request.resumeId && sessionId !== request.resumeId) || typeof event.is_error !== 'boolean') {
          throw new ProtocolFailure('blocked', 'Claude returned an unexpected terminal result.');
        }
        terminal = event;
        continue;
      }
      if (!sessionId || terminal) continue;
      const signals = signalsBySession.get(sessionId) ?? {};
      recordClaudeSignal(event, signals);
      signalsBySession.set(sessionId, signals);
    }
  } catch (error) {
    await closeProvider(process);
    return failureResult(error);
  }
  const status = await process.closed;
  if (status.spawnFailed) return { outcome: 'blocked', message: 'Claude CLI is unavailable.' };
  const sessionId = identifier(terminal?.session_id);
  if (status.timedOut || status.signal) return { outcome: 'interrupted', message: 'Claude CLI stopped before clean shutdown.', ...(sessionId ? { sessionId } : {}) };
  if (!terminal || !sessionId) {
    if (status.code === 1 && signalsBySession.size === 0) return { outcome: 'blocked', message: 'Claude CLI rejected its startup configuration.' };
    return { outcome: 'interrupted', message: 'Claude CLI stopped without a terminal result.' };
  }
  if (terminal.is_error === true) return { ...failedClaudeTurn(signalsBySession.get(sessionId)), sessionId };
  if (status.code !== 0 || terminal.subtype !== 'success') {
    return { outcome: 'blocked', message: 'Claude did not confirm a successful terminal result.', sessionId };
  }
  const usage = claudeUsage(terminal, request.model);
  return { ...structuredResult(terminal.structured_output, request.output), sessionId, ...(usage ? { usage } : {}) };
}
