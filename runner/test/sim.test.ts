import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { GitHubConflictError, GitHubTransportError } from '../src/github.js';
import { SimulatedGithub, simBotId } from '../src/github-sim.js';
import { runCodex } from '../src/providers/codex.js';
import { fixturesDir, loadScenarios, runScenario } from '../src/sim/scenario.js';
import { statusQuestion } from '../src/sim/script.js';

const runner = fileURLToPath(new URL('../../', import.meta.url));
const repo = { owner: 'neon-sim', name: 'shelf', id: 4242 };

function simulated(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'neon-sim-'));
  const baseSha = SimulatedGithub.init(join(dir, 'github'), repo, join(fixturesDir, 'recette'));
  const gh = new SimulatedGithub(join(dir, 'github'));
  t.after(() => {
    gh.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, gh, baseSha };
}

for (const scenario of loadScenarios([join(runner, 'test', 'scenarios')])) {
  test('scenario ' + scenario.id + ': ' + scenario.title, async () => {
    const report = await runScenario(scenario);
    assert.deepEqual(report.failures, [], JSON.stringify(report.events, null, 1));
  });
}

test('the simulated remote refuses to replace an existing Neon branch', async (t) => {
  const { dir, gh, baseSha } = simulated(t);
  const work = join(dir, 'work');
  mkdirSync(work);
  spawnSync('git', ['init', '--quiet'], { cwd: work });
  await gh.git(repo, ['fetch', baseSha], work);
  await gh.git(repo, ['push', baseSha, 'neon/issue-1'], work);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@invalid' };
  spawnSync('git', ['-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '-m', 'other'], { cwd: work, env });
  const other = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).stdout.trim();
  // An empty lease requires an absent ref: a different SHA never replaces a published branch.
  await assert.rejects(gh.git(repo, ['push', other, 'neon/issue-1'], work), GitHubTransportError);
  assert.equal(gh.snapshot().branches['neon/issue-1'], baseSha);
  await assert.rejects(gh.git(repo, ['push', baseSha, 'main'], work), TypeError);
  await assert.rejects(gh.git(repo, ['clone', 'x'], work), /Unsupported/);
  assert.equal(gh.snapshot().counters.pushes, 1);
});

test('the simulated GitHub checks the repository identity and duplicate markers', async (t) => {
  const { gh } = simulated(t);
  const issue = gh.createIssue('Status', 'Body');
  await assert.rejects(gh.listIssueComments({ ...repo, id: 1 }, issue), GitHubConflictError);
  await assert.rejects(gh.issue(repo, 99), (error: unknown) => error instanceof GitHubTransportError && error.status === 404);
  const marker = '<!-- neon:run:question-Q1 -->';
  await gh.getOrPostComment(repo, issue, marker, 'Q1', true);
  assert.equal((await gh.getOrPostComment(repo, issue, marker, 'Q1', true))?.authorId, simBotId);
  gh.comment(issue, simBotId, 'copy\n\n' + marker, 'Bot');
  await assert.rejects(gh.getOrPostComment(repo, issue, marker, 'Q1', true), GitHubConflictError);
  assert.equal(gh.snapshot().counters.commentPosts, 1);
});

test('the scripted Codex App Server drives the real Codex adapter', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'neon-scripted-codex-'));
  const bin = join(root, 'bin');
  const checkout = join(root, 'checkout');
  mkdirSync(bin);
  mkdirSync(join(checkout, 'docs', 'neon-poc'), { recursive: true });
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexec ' + process.execPath + ' '
    + join(runner, 'dist', 'src', 'sim', 'codex-app-server.js') + ' "$@"\n', { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + (path ?? '/usr/bin:/bin');
  t.after(() => {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  });
  const prompt = (answers: { answer: string }[]) => 'Task\n' + JSON.stringify({
    issue: { title: 'Status', body: 'Document the status.\nneon-sim: question' }, answers,
  });

  const question = await runCodex({ provider: 'codex', prompt: prompt([]), cwd: checkout });
  assert.deepEqual(question, { outcome: 'needs_input', message: statusQuestion, sessionId: 'sim-thread' });

  const candidate = await runCodex({ provider: 'codex', prompt: prompt([{ answer: 'Use "Available".' }]), cwd: checkout, resumeId: 'sim-thread' });
  assert.equal(candidate.outcome, 'candidate');
  assert.match(readFileSync(join(checkout, 'docs', 'neon-poc', 'status.md'), 'utf8'), /^Status: Available$/m);
});

test('neon sim run exits non-zero when a scenario fails', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-sim-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broken = readFileSync(join(runner, 'test', 'scenarios', 'poc-happy-path.yaml'), 'utf8').replace('pushes: 1', 'pushes: 2');
  writeFileSync(join(dir, 'broken.yaml'), broken);
  const run = spawnSync(process.execPath, [join(runner, 'dist', 'src', 'cli.js'), 'sim', 'run', join(dir, 'broken.yaml')], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /counter pushes: 1, expected 2/);
});
