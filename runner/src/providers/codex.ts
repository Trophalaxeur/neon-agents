import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maxPageUrl, maxQuery, maxSearches, type Searched, type SearchMode } from '../research.js';
import {
  closeProvider, count, decodeObject, failureResult, identifier, jsonEvents, label, launch, object,
  ProtocolFailure, schemaFor, structuredResult, timestampMs,
  type JsonObject, type ProviderRequest, type ProviderResult, type ProviderUsage,
} from './protocol.js';

/** Permission profiles of the commands an agent runs, and the sandbox Codex 0.179.0 reports for each. */
const profiles = {
  write: { id: 'neon-write', extends: ':workspace', sandbox: 'workspaceWrite' },
  read: { id: 'neon-read', extends: ':read-only', sandbox: 'readOnly' },
} as const;

/** Where the commands of a writing agent keep what is no part of its change: a mount of its container, gone with it. */
export const scratch = '/scratch';

/**
 * No way out, and no way to read the login or the sessions of other projects: Codex needs them, the code an agent runs
 * does not. The rest of that directory stays readable, since Codex starts its own sandbox from there.
 *
 * With its network off, Codex also refuses what tests are made of: a program that waits for another one, a server on the
 * local address. So the commands of a writing agent get a network of their own instead, where nothing but themselves
 * answers: the proxy of Codex is its only door, and lets no name through. `isolated` proves it before each turn. Codex ends a
 * command that asks for a name, and npm asks whether there is a newer npm, unless it is told that it is offline.
 */
function profileArgs(home: string): string[] {
  const denied = ['auth.json', 'sessions', 'archived_sessions', 'log', '*.sqlite*'].map((name) => JSON.stringify(join(home, name)) + '="deny"');
  return Object.values(profiles).flatMap((profile) => {
    const writes = profile.id === 'neon-write';
    const filesystem = [...denied, ...(writes ? ['":tmpdir"="read"', '":slash_tmp"="read"', `"${scratch}"="write"`] : [])].join(',');
    const network = writes ? 'enabled=true,mode="limited",domains={},allow_local_binding=true,dangerously_allow_all_unix_sockets=true' : 'enabled=false';
    return ['-c', `permissions.${profile.id}={extends="${profile.extends}",filesystem={${filesystem}},network={${network}}}`];
  });
}

/** Fails unless the commands of the agent see no other network interface than their own loopback. */
const isolated = ['/bin/sh', '-c', 'test "$(tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " \\n")" = lo'];

function codexArgs(cwd: string, permissions: string, search?: SearchMode): string[] {
  return [
    'app-server', '--listen', 'stdio://',
    ...profileArgs(process.env.CODEX_HOME ?? join(homedir(), '.codex')), '-c', `default_permissions="${permissions}"`,
    ...(permissions === profiles.write.id ? ['--enable', 'network_proxy', '-c', `shell_environment_policy.set={TMPDIR="${scratch}",HOME="${scratch}",npm_config_offline="true"}`] : []),
    '-c', 'model_provider="openai"', '-c', 'mcp_servers={}',
    // The search runs at the provider, outside the sandbox: on by default, it sends words of the request to search engines.
    '-c', `web_search="${search ?? 'disabled'}"`,
    '-c', `projects.${JSON.stringify(cwd)}.trust_level="untrusted"`,
    '--disable', 'apps', '--disable', 'hooks', '--disable', 'plugins',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '--disable', 'skill_mcp_dependency_install', '--disable', 'skill_search',
    // Who reads pages of the web runs nothing.
    ...(search ? ['--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'view_image'] : []),
  ];
}

function failedCodexTurn(info: unknown): ProviderResult {
  if (info === 'usageLimitExceeded') return { outcome: 'quota', message: 'Codex subscription usage limit reached.' };
  if (['rateLimitExceeded', 'serverOverloaded', 'internalServerError', 'flexUnavailable'].includes(String(info))) {
    return { outcome: 'retry', message: 'Codex reported a temporary upstream failure.' };
  }
  const upstream = object(info);
  for (const type of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']) {
    const detail = object(upstream?.[type]);
    if (!detail) continue;
    const status = detail.httpStatusCode;
    if (status === null || status === 408 || status === 429 || (typeof status === 'number' && status >= 500)) {
      return { outcome: 'retry', message: 'Codex reported a temporary network or upstream failure.' };
    }
  }
  return { outcome: 'blocked', message: 'Codex turn failed. Check native login, sandbox and provider configuration.' };
}

type QuotaWindow = NonNullable<ProviderUsage['quota']>;

function codexWindows(result: JsonObject): QuotaWindow[] {
  const snapshot = object(object(result.rateLimitsByLimitId)?.codex) ?? object(result.rateLimits);
  return ['primary', 'secondary'].flatMap((key) => {
    const window = object(snapshot?.[key]);
    const usedPercent = count(window?.usedPercent);
    if (usedPercent === undefined) return [];
    const [windowMinutes, resetsAt] = [count(window?.windowDurationMins), timestampMs(window?.resetsAt)];
    return [{ usedPercent, ...(windowMinutes === undefined ? {} : { windowMinutes }), ...(resetsAt === undefined ? {} : { resetsAt }) }];
  });
}

function longest(windows: QuotaWindow[]): QuotaWindow | undefined {
  return [...windows].sort((a, b) => (b.windowMinutes ?? 0) - (a.windowMinutes ?? 0))[0];
}

// App Server uses newline-delimited JSON-RPC messages without a jsonrpc field.
class AppServer {
  private readonly events;
  private requestId = 0;

  constructor(private readonly process: ReturnType<typeof launch>) {
    this.events = jsonEvents(process.child.stdout);
  }

  async notify(method: string, params: JsonObject): Promise<void> {
    await this.send({ method, params });
  }

  private async send(data: JsonObject): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.process.child.stdin.write(`${JSON.stringify(data)}\n`, error => {
        if (error) reject(new ProtocolFailure('interrupted', 'Codex App Server closed its input.'));
        else resolve();
      });
    });
  }

  /** Sends a request without waiting: its answer comes among the events, under the returned ID. */
  async ask(method: string, params: JsonObject): Promise<number> {
    const id = ++this.requestId;
    await this.send({ id, method, params });
    return id;
  }

  async request(method: string, params: JsonObject, notify?: (event: JsonObject) => void): Promise<JsonObject> {
    const id = await this.ask(method, params);
    for (;;) {
      const event = await this.next();
      if (event.id !== id || event.method !== undefined) {
        notify?.(event);
        continue;
      }
      const result = object(event.result);
      if (!result || event.error !== undefined) throw new ProtocolFailure('blocked', `Codex App Server rejected ${method}.`);
      return result;
    }
  }

  async next(): Promise<JsonObject> {
    const event = await this.events.next();
    if (event.done) throw new ProtocolFailure('interrupted', 'Codex App Server stopped without a terminal result.');
    // No interactive permissions or other server-initiated requests are supported in the POC.
    if (event.value.id !== undefined && event.value.method !== undefined) {
      throw new ProtocolFailure('blocked', 'Codex App Server requested an unsupported approval or action.');
    }
    return event.value;
  }
}

// `thread/tokenUsage/updated` (Codex 0.179.0): the thread's running total, so a resumed thread counts its earlier turns.
function tokenUsage(params: JsonObject, usage: ProviderUsage): void {
  const total = object(object(params.tokenUsage)?.total);
  if (!total) return;
  usage.scope = 'thread';
  usage.inputTokens = count(total.inputTokens);
  usage.cachedInputTokens = count(total.cachedInputTokens);
  usage.outputTokens = count(total.outputTokens);
  usage.reasoningOutputTokens = count(total.reasoningOutputTokens);
  usage.totalTokens = count(total.totalTokens);
}

/** A search names its words; the pages it opened are the ones that came back, not the one that was asked for. */
function noteSearch(item: JsonObject, { queries, pages }: Searched): void {
  const action = object(item.action);
  const texts = (value: unknown) => Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : typeof value === 'string' ? [value] : [];
  if (action?.type === 'search') queries.push(...[...new Set([...texts(action.query), ...texts(action.queries)])].map((query) => query.slice(0, maxQuery)));
  else if (Array.isArray(item.results)) pages.push(...item.results.flatMap((result) => texts(object(result)?.url)).filter((url) => url.length <= maxPageUrl));
  queries.splice(maxSearches);
  pages.splice(maxSearches);
}

async function codexTurn(client: AppServer, threadId: string, request: ProviderRequest, permissions: string,
  usage: ProviderUsage, opening: { quota?: QuotaWindow }, searched: Searched): Promise<ProviderResult> {
  const pending: JsonObject[] = [];
  // Read as the turn begins and never waited for: an account that does not answer must not hold the turn.
  const asked = await client.ask('account/rateLimits/read', {});
  const answered = (event: JsonObject): boolean => {
    if (event.id !== asked) return false;
    opening.quota = longest(codexWindows(object(event.result) ?? {}));
    return true;
  };
  const reply = await client.request('turn/start', {
    threadId,
    input: [{ type: 'text', text: request.prompt }, ...(request.pictures ?? []).map((path) => ({ type: 'localImage', path }))],
    cwd: request.cwd,
    approvalPolicy: 'never',
    permissions,
    outputSchema: schemaFor(request),
    ...(request.model ? { model: request.model } : {}),
    ...(request.effort ? { effort: request.effort } : {}),
  }, event => {
    if (answered(event)) return;
    if (!['item/completed', 'turn/completed', 'error', 'thread/tokenUsage/updated'].includes(String(event.method))) return;
    if (pending.length >= 64) throw new ProtocolFailure('blocked', 'Codex sent too many events before acknowledging its turn.');
    pending.push(event);
  });
  const turnId = identifier(object(reply.turn)?.id);
  if (!turnId) throw new ProtocolFailure('blocked', 'Codex did not return a valid turn identifier.');

  let finalText: string | undefined;
  let nonRetryingError: unknown;
  for (;;) {
    const event = pending.shift() ?? await client.next();
    if (answered(event)) continue;
    const params = object(event.params);
    if (params?.threadId !== threadId) continue;
    if (event.method === 'turn/completed') {
      const turn = object(params.turn);
      if (turn?.id !== turnId) continue;
      if (turn.status === 'interrupted') return { outcome: 'interrupted', message: 'Codex turn was interrupted.' };
      if (turn.status === 'failed') return failedCodexTurn(object(turn.error)?.codexErrorInfo ?? nonRetryingError);
      if (turn.status !== 'completed') throw new ProtocolFailure('blocked', 'Codex sent an invalid terminal turn status.');
      return structuredResult(finalText ? decodeObject(finalText) : undefined, request.output);
    }
    if (params.turnId !== turnId) continue;
    if (event.method === 'thread/tokenUsage/updated') tokenUsage(params, usage);
    else if (event.method === 'error') {
      nonRetryingError = params.willRetry === false ? object(params.error)?.codexErrorInfo : undefined;
    } else if (event.method === 'item/completed') {
      const item = object(params.item);
      if (item?.type === 'webSearch') noteSearch(item, searched);
      if (item?.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer') && typeof item.text === 'string') {
        finalText = item.text;
      }
    }
  }
}

/** Told after the turn, for the record only: an account that does not answer changes nothing to the result. */
async function quotaWindows(client: AppServer): Promise<QuotaWindow[]> {
  const deadline = new AbortController();
  try {
    return await Promise.race([
      client.request('account/rateLimits/read', {}).then(codexWindows),
      delay(3000, [], { signal: deadline.signal, ref: false }),
    ]);
  } catch {
    return [];
  } finally {
    deadline.abort();
  }
}

export async function runCodex(request: ProviderRequest): Promise<ProviderResult> {
  const profile = profiles[request.output === undefined ? 'write' : 'read'];
  const permissions = profile.id;
  const process = launch('codex', codexArgs(request.cwd, permissions, request.search), request.cwd, request.timeoutMs);
  const client = new AppServer(process);
  let sessionId: string | undefined;
  let result: ProviderResult;
  const usage: ProviderUsage = {};
  const searched: Searched = { queries: [], pages: [] };
  try {
    // Codex 0.179.0 takes a permission profile from experimental clients only.
    await client.request('initialize', { clientInfo: { name: 'neon-minimal', title: 'Neon minimal', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    await client.notify('initialized', {});
    const account = await client.request('account/read', { refreshToken: false });
    if (object(account.account)?.type !== 'chatgpt') throw new ProtocolFailure('blocked', 'Codex requires a native ChatGPT login.');

    // A native sandbox startup error can prevent even a harmless command inside Podman.
    const check = await client.request('command/exec', { command: isolated, cwd: request.cwd, permissionProfile: permissions, timeoutMs: 5000 });
    if (check.exitCode !== 0) throw new ProtocolFailure('blocked', 'Codex native sandbox preflight failed.');

    const params = { cwd: request.cwd, approvalPolicy: 'never', permissions, modelProvider: 'openai' };
    const reply = request.resumeId
      ? await client.request('thread/resume', { ...params, threadId: request.resumeId, excludeTurns: true })
      : await client.request('thread/start', params);
    const thread = object(reply.thread);
    sessionId = identifier(thread?.id);
    if (!sessionId || (request.resumeId && sessionId !== request.resumeId)) {
      throw new ProtocolFailure('blocked', 'Codex returned an unexpected thread identifier.');
    }
    if ((reply.modelProvider ?? thread?.modelProvider) !== 'openai' || object(reply.sandbox)?.type !== profile.sandbox
      || object(reply.activePermissionProfile)?.id !== permissions) {
      throw new ProtocolFailure('blocked', 'Codex did not confirm the expected provider and sandbox.');
    }
    // A turn override applies to this turn and the next ones; otherwise the thread's model and effort apply.
    usage.model = label(request.model ?? reply.model);
    usage.effort = label(request.effort ?? reply.reasoningEffort);
    const opening: { quota?: QuotaWindow } = {};
    result = await codexTurn(client, sessionId, request, permissions, usage, opening, searched);
    const windows = await quotaWindows(client);
    const closing = longest(windows);
    if (closing) usage.quota = { ...closing, ...(opening.quota ? { usedBefore: opening.quota.usedPercent } : {}) };
    if (result.outcome === 'quota') {
      // The confirmed terminal event establishes quota. The snapshot only supplies an optional expiry.
      const resets = windows.flatMap(({ usedPercent, resetsAt }) => usedPercent >= 100 && resetsAt !== undefined ? [resetsAt] : []);
      if (resets.length) result.resetAt = Math.max(...resets);
    }
  } catch (error) {
    result = failureResult(error);
  }
  const status = await closeProvider(process);
  if (status.spawnFailed) return { outcome: 'blocked', message: 'Codex CLI is unavailable.' };
  if (status.timedOut || (status.signal && !(status.stoppedByAdapter && result.outcome === 'quota'))) {
    return { outcome: 'interrupted', message: 'Codex CLI stopped before clean shutdown.', ...(sessionId ? { sessionId } : {}) };
  }
  if (status.code !== 0 && result.outcome !== 'quota' && result.outcome !== 'retry' && result.outcome !== 'blocked') {
    return { outcome: 'interrupted', message: 'Codex CLI exited unexpectedly.', ...(sessionId ? { sessionId } : {}) };
  }
  const reported = Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined));
  return { ...result, ...(sessionId ? { sessionId } : {}), ...(Object.keys(reported).length ? { usage: reported } : {}), ...(request.search ? { searched } : {}) };
}
