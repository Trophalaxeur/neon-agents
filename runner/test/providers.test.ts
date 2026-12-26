import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runProvider } from '../src/providers/index.js';
import { structuredResult } from '../src/providers/protocol.js';
import { providerResultSchema } from '../src/worker/protocol.js';

const codex = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.GITHUB_TOKEN) process.exit(13);
const searches = fs.readFileSync('codex-case', 'utf8') === 'read-search';
if (!process.argv.includes('web_search="' + (searches ? 'live' : 'disabled') + '"') || process.argv.includes('shell_tool') !== searches) process.exit(19);
const profiles = process.argv.filter(argument => argument.startsWith('permissions.'));
const closed = profile => profile.startsWith('permissions.neon-write') ? profile.includes('network={enabled=true,mode="limited",domains={},') : profile.includes('network={enabled=false}');
if (profiles.length !== 2 || !profiles.every(profile => /\\/auth\\.json"="deny"/.test(profile) && closed(profile))) process.exit(20);
const write = event => process.stdout.write(JSON.stringify(event) + '\\n');
let threadId = 'codex-thread';
let quotaReads = 0;
const turnId = 'codex-turn';
const scenario = fs.readFileSync('codex-case', 'utf8');
const notice = (method, params) => write({ method, params: { threadId, turnId, ...params } });
const complete = (status, error) => notice('turn/completed', { turn: { id: turnId, status, error } });
const quota = { codexErrorInfo: 'usageLimitExceeded' };
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => write({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'account/read') reply({ account: { type: scenario === 'api-key' ? 'apiKey' : 'chatgpt' } });
  const read = scenario.startsWith('read');
  const permissions = read ? 'neon-read' : 'neon-write';
  const sandbox = { type: read ? 'readOnly' : 'workspaceWrite' };
  if (method === 'command/exec') {
    if (params.permissionProfile !== permissions || process.argv.includes('network_proxy') === read) process.exit(14);
    reply({ exitCode: scenario === 'way-out' ? 1 : 0 });
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/resume') threadId = params.threadId;
    if (params.permissions !== permissions) process.exit(17);
    // A login store that still names a sandbox mode makes Codex ignore the profile.
    const activePermissionProfile = scenario === 'no-profile' ? null : { id: permissions };
    reply({ thread: { id: threadId }, model: 'gpt-thread-default', reasoningEffort: 'medium', modelProvider: 'openai', sandbox, activePermissionProfile });
  }
  if (method === 'turn/start') {
    if (params.approvalPolicy !== 'never' || !params.outputSchema || params.permissions !== permissions) process.exit(15);
    if (read && !params.outputSchema.properties.route) process.exit(18);
    fs.writeFileSync('turn-route', JSON.stringify({ model: params.model, effort: params.effort }));
    fs.writeFileSync('turn-input', JSON.stringify(params.input));
    reply({ turn: { id: turnId, status: 'inProgress' } });
    const total = { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 90, reasoningOutputTokens: 40, totalTokens: 1290 };
    notice('thread/tokenUsage/updated', { tokenUsage: { total, last: total, modelContextWindow: 400000 } });
    if (scenario === 'quota') {
      fs.writeFileSync('docs/neon-poc/status.md', 'partial tracked change');
      fs.writeFileSync('docs/neon-poc/continuation.md', 'partial untracked change');
      notice('error', { willRetry: false, error: quota });
      complete('failed', null);
    } else if (scenario === 'aborted') {
      notice('error', { willRetry: false, error: quota });
      process.stdout.end(() => process.exit(1));
    } else if (scenario === 'retry') {
      notice('error', { turnId: 'stale-turn', willRetry: false, error: quota });
      notice('error', { willRetry: true, error: quota });
      complete('failed', { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } });
    } else if (scenario === 'read') {
      notice('item/completed', { item: { type: 'agentMessage', text: '{"route":"fix","reason":"One bug.","refs":["src/a.ts"],"question":""}' } });
      complete('completed', null);
    } else if (scenario === 'read-search') {
      const search = item => notice('item/completed', { item: { type: 'webSearch', ...item } });
      search({ query: 'loans', action: { type: 'search', query: 'loans', queries: ['loans', 'library loans'] }, results: [{ url: 'https://listed.example.org/' }] });
      search({ query: '', action: { type: 'openPage', url: 'https://asked.example.org/' }, results: [{ url: 'https://opened.example.org/loans', title: 'Loans' }, { title: 'No address' }] });
      search({ query: '', action: { type: 'other' } });
      notice('item/completed', { item: { type: 'agentMessage', text: '{"route":"fix"}' } });
      complete('completed', null);
    } else if (scenario === 'read-invalid') {
      notice('item/completed', { item: { type: 'agentMessage', text: '["not an object"]' } });
      complete('completed', null);
    } else if (scenario === 'model-quota') {
      notice('item/completed', { item: { type: 'agentMessage', text: '{"outcome":"quota","message":"quota reached"}' } });
      complete('completed', null);
    } else {
      notice('item/completed', { item: { type: 'agentMessage', text: '{"outcome":"needs_input","message":"Which label?"}' } });
      complete('completed', null);
    }
  }
  if (method === 'account/rateLimits/read') reply({ rateLimits: {
    primary: { usedPercent: 100, resetsAt: 1900000000, windowDurationMins: 300 }, secondary: { usedPercent: 10 + ++quotaReads, resetsAt: 1900500000, windowDurationMins: 10080 } } });
});
`;

const claude = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_USE_BEDROCK) process.exit(13);
if (process.argv[2] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }, null, 2));
} else {
  if (!process.argv.includes('--restricted') || !process.argv.includes('--strict-mcp-config') || process.argv.includes('--bare')) process.exit(14);
  const session_id = '0431f1dc-dfd2-42f0-81d4-8edff23f3a69';
  const write = event => console.log(JSON.stringify({ session_id, ...event }));
  const scenario = fs.readFileSync('claude-case', 'utf8');
  if (scenario === 'quota' || scenario === 'foreign-quota') {
    write({ type: 'rate_limit_event', session_id: scenario === 'quota' ? session_id : 'foreign-session',
      rate_limit_info: { status: 'rejected', errorCode: 'credits_required', resetsAt: 1900000001 } });
    write({ type: 'assistant', error: 'rate_limit' });
    write({ type: 'result', subtype: 'success', is_error: true });
    process.exitCode = 1;
  } else {
    if (fs.readFileSync('docs/neon-poc/status.md', 'utf8') !== 'partial tracked change') process.exit(15);
    if (fs.readFileSync('docs/neon-poc/continuation.md', 'utf8') !== 'partial untracked change') process.exit(16);
    fs.writeFileSync('docs/neon-poc/status.md', 'completed by Claude');
    write({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', overageStatus: 'rejected' } });
    write({ type: 'result', subtype: 'success', is_error: false, structured_output: { outcome: 'candidate', message: 'Status complete.' } });
  }
}
`;

async function fixture(t: TestContext, codexCase = 'quota', claudeCase = 'candidate'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'neon-provider-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binaries = join(root, 'bin');
  const checkout = join(root, 'checkout');
  await Promise.all([mkdir(binaries), mkdir(join(checkout, 'docs', 'neon-poc'), { recursive: true })]);
  const originalEnvironment = { ...process.env };
  t.after(() => {
    for (const key of ['PATH', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'CLAUDE_CODE_USE_BEDROCK']) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  });
  process.env.PATH = `${binaries}:${process.env.PATH ?? ''}`;
  process.env.OPENAI_API_KEY = 'ignored-placeholder';
  process.env.ANTHROPIC_API_KEY = 'ignored-placeholder';
  process.env.GITHUB_TOKEN = 'ignored-placeholder';
  process.env.CLAUDE_CODE_USE_BEDROCK = '1';
  await Promise.all([
    writeFile(join(binaries, 'codex'), codex, { mode: 0o700 }),
    writeFile(join(binaries, 'claude'), claude, { mode: 0o700 }),
    writeFile(join(checkout, 'codex-case'), codexCase),
    writeFile(join(checkout, 'claude-case'), claudeCase),
    writeFile(join(checkout, 'docs', 'neon-poc', 'status.md'), 'initial'),
  ]);
  return checkout;
}

test('confirmed Codex quota keeps partial files for Claude and captures the reset', async t => {
  const cwd = await fixture(t);
  const codexResult = await runProvider({ provider: 'codex', cwd, prompt: 'Update the status.' });
  assert.equal(codexResult.outcome, 'quota');
  assert.equal(codexResult.resetAt, 1900000000000);
  assert.equal(codexResult.sessionId, 'codex-thread');
  const claudeResult = await runProvider({ provider: 'claude', cwd, prompt: 'Resume work from the checkout.' });
  assert.equal(claudeResult.outcome, 'candidate');
  assert.equal(await readFile(join(cwd, 'docs', 'neon-poc', 'status.md'), 'utf8'), 'completed by Claude');
});

for (const [scenario, outcome] of [
  ['retry', 'retry'], ['aborted', 'interrupted'], ['model-quota', 'retry'], ['api-key', 'blocked'], ['no-profile', 'blocked'], ['way-out', 'blocked'], ['clarification', 'needs_input'],
] as const) {
  test(`Codex ${scenario} returns ${outcome}`, async t => {
    const cwd = await fixture(t, scenario);
    const result = await runProvider({ provider: 'codex', cwd, prompt: 'Update the status.', resumeId: 'saved-thread' });
    assert.equal(result.outcome, outcome);
    if (outcome === 'needs_input') assert.equal(result.sessionId, 'saved-thread');
  });
}

test('Codex applies the routed model and effort and reports the thread usage', async t => {
  const cwd = await fixture(t, 'clarification');
  const routed = await runProvider({ provider: 'codex', cwd, prompt: 'Update the status.', model: 'gpt-routed', effort: 'high' });
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'turn-route'), 'utf8')), { model: 'gpt-routed', effort: 'high' });
  assert.deepEqual(routed.usage, {
    model: 'gpt-routed', effort: 'high', scope: 'thread', inputTokens: 1200, cachedInputTokens: 800,
    outputTokens: 90, reasoningOutputTokens: 40, totalTokens: 1290,
    quota: { usedPercent: 12, windowMinutes: 10080, resetsAt: 1900500000000, usedBefore: 11 },
  });
  const defaults = await runProvider({ provider: 'codex', cwd, prompt: 'Update the status.' });
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'turn-route'), 'utf8')), {});
  assert.equal(defaults.usage?.model, 'gpt-thread-default');
  assert.equal(defaults.usage?.effort, 'medium');
});

test('a read-only role runs Codex in the read-only sandbox and returns its structured output unvalidated', async t => {
  const cwd = await fixture(t, 'read');
  const result = await runProvider({ provider: 'codex', cwd, prompt: 'Triage the request.', output: 'triage@1' });
  assert.equal(result.outcome, 'output');
  assert.deepEqual(result.output, { route: 'fix', reason: 'One bug.', refs: ['src/a.ts'], question: '' });
  await runProvider({ provider: 'codex', cwd, prompt: 'Look.', output: 'triage@1', pictures: ['/shots/1.png'] });
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'turn-input'), 'utf8')), [{ type: 'text', text: 'Look.' }, { type: 'localImage', path: '/shots/1.png' }]);
  const invalid = await runProvider({ provider: 'codex', cwd: await fixture(t, 'read-invalid'), prompt: 'Triage.', output: 'triage@1' });
  assert.equal(invalid.outcome, 'retry');
  assert.equal(invalid.output, undefined);
});

test('an agent that searches the web has no other tool, and only the pages it opened count as read', async t => {
  const cwd = await fixture(t, 'read-search');
  const result = await runProvider({ provider: 'codex', cwd, prompt: 'Look it up.', output: 'triage@1', search: 'live' });
  assert.deepEqual([result.outcome, result.searched], ['output', { queries: ['loans', 'library loans'], pages: ['https://opened.example.org/loans'] }]);
  providerResultSchema.parse(result);
  assert.equal((await runProvider({ provider: 'claude', cwd, prompt: 'Look it up.', output: 'triage@1', search: 'live' })).outcome, 'blocked');
});

for (const [scenario, outcome] of [['quota', 'quota'], ['foreign-quota', 'retry']] as const) {
  test(`Claude ${scenario} returns ${outcome}`, async t => {
    const cwd = await fixture(t, 'quota', scenario);
    const result = await runProvider({ provider: 'claude', cwd, prompt: 'Update the status.' });
    assert.equal(result.outcome, outcome);
    assert.equal(result.resetAt, outcome === 'quota' ? 1900000001000 : undefined);
  });
}

test('a long answer is cut rather than refused, and one nobody can read is tried again', () => {
  const choice = { choice: 'c'.repeat(400), reason: 'r', alternatives: ['', 'a', 'b', 'c', 'd'] };
  const result = structuredResult({ outcome: 'candidate', message: 'm'.repeat(3000), hypotheses: Array.from({ length: 25 }, () => choice) });
  assert.deepEqual([result.outcome, result.message.length, result.hypotheses?.length], ['candidate', 2000, 20]);
  assert.deepEqual(result.hypotheses?.[0], { choice: 'c'.repeat(300), reason: 'r', alternatives: ['a', 'b', 'c'] });
  providerResultSchema.parse(result);
  for (const value of [undefined, { outcome: 'done', message: 'x', hypotheses: [] }]) assert.equal(structuredResult(value).outcome, 'retry');
});
