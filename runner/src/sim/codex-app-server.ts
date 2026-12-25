// Scripted stand-in for `codex app-server` in the `scripted` worker image (simulation mode).
// It speaks the App Server JSON-RPC subset used by providers/codex.ts, so the real adapter runs
// unchanged; the turn outcome and the edited files come from scriptedTurn().
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { scriptedRole, scriptedSearch, scriptedTurn } from './script.js';

const threadId = 'sim-thread';
let turns = 0;

function emit(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function applyFiles(cwd: string, files: Record<string, string | null>): void {
  const root = resolve(cwd);
  for (const [path, content] of Object.entries(files)) {
    const target = resolve(join(root, path));
    if (!target.startsWith(root + sep)) throw new Error('Scripted path escapes the checkout');
    if (content === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function turn(id: unknown, params: Record<string, unknown>): void {
  const input = Array.isArray(params.input) ? params.input as { text?: unknown }[] : [];
  const text = input.map((item) => typeof item.text === 'string' ? item.text : '').join('\n');
  const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
  const output = scriptedRole(text);
  let final: unknown = output;
  if (!output) {
    const result = scriptedTurn(text);
    applyFiles(cwd, result.files);
    final = { outcome: result.outcome, message: result.message, hypotheses: result.hypotheses ?? [] };
  }
  const turnId = 'sim-turn-' + ++turns;
  emit({ id, result: { turn: { id: turnId } } });
  const { queries, pages } = scriptedSearch(text);
  const searched = [...queries.map((query) => ({ action: { type: 'search', query, queries: [query] }, results: [] })), ...(queries.length ? [{ action: { type: 'openPage' }, results: pages.map((url) => ({ url })) }] : [])];
  for (const item of searched) emit({ method: 'item/completed', params: { threadId, turnId, item: { type: 'webSearch', ...item } } });
  emit({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(final) } } });
  emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
  const reply = (result: Record<string, unknown>) => emit({ id: message.id, result });
  const profile = message.params?.permissions;
  const thread = {
    thread: { id: threadId, modelProvider: 'openai' }, modelProvider: 'openai', sandbox: { type: profile === 'neon-read' ? 'readOnly' : 'workspaceWrite' },
    activePermissionProfile: { id: profile },
  };
  switch (message.method) {
    case 'initialize':
      reply({});
      break;
    case 'initialized':
      break;
    case 'account/read':
      reply({ account: { type: 'chatgpt' } });
      break;
    case 'command/exec':
      reply({ exitCode: 0 });
      break;
    case 'thread/start':
    case 'thread/resume':
      reply(thread);
      break;
    case 'turn/start':
      turn(message.id, message.params ?? {});
      break;
    default:
      if (message.id !== undefined) emit({ id: message.id, error: { code: -32601, message: 'Unsupported scripted method' } });
  }
});
