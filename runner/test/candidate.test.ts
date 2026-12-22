import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { GitCandidateWork, checkChanges, type ChangedFile } from '../src/candidate.js';
import { projectSchema, type Project } from '../src/config.js';
import type { GitHubPort } from '../src/github.js';

const runId = 'c0d29bea-1d3c-4c28-9a7a-f4a4b4823114';
const verifier = '#!/bin/sh\nset -eu\ntest -f docs/neon-poc/status.md\n';

function command(cwd: string, executable: string, ...args: string[]): string {
  return execFileSync(executable, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t: TestContext, attributes?: string) {
  const root = mkdtempSync(join(tmpdir(), 'neon-candidate-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const origin = join(root, 'origin');
  const publication = join(root, 'publication');
  const spool = join(root, 'spool');
  for (const path of [origin, publication, spool]) mkdirSync(path);
  for (const path of ['.neon', 'docs/neon-poc', 'scripts']) mkdirSync(join(origin, path), { recursive: true });

  writeFileSync(join(origin, '.neon/config.json'), JSON.stringify({
    schemaVersion: 1, instructions: 'AGENTS.md', profile: 'poc-docs', verification: 'docs-poc',
  }));
  writeFileSync(join(origin, 'AGENTS.md'), 'Use the fictional account.\n');
  writeFileSync(join(origin, 'scripts/neon-verify.sh'), verifier);
  writeFileSync(join(origin, 'docs/neon-poc/status.md'), 'Status: Pending\n');
  if (attributes) writeFileSync(join(origin, '.gitattributes'), attributes);
  command(origin, 'git', 'init', '--quiet', '--initial-branch=main');
  command(origin, 'git', 'add', '.');
  command(origin, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Fixture');
  const baseSha = command(origin, 'git', 'rev-parse', 'HEAD');
  const project: Project = projectSchema.parse({
    owner: 'Example', name: 'example-app', id: 21, baseRef: 'main', policySha: baseSha,
    issueNumbers: [7], actorIds: [9], publish: true,
  });
  const localTransport: Pick<GitHubPort, 'git'> = {
    async git(_repo, args, cwd) {
      if (args[0] === 'fetch') return command(cwd, 'git', 'fetch', origin, args[1]!);
      if (args[0] === 'push') return command(cwd, 'git', 'push', origin, `${args[1]}:refs/heads/${args[2]}`);
      throw new Error('Unexpected Git transport');
    },
  };
  const work = new GitCandidateWork(localTransport as GitHubPort, publication, spool);
  return { origin, project, baseSha, spool, work };
}

function change(path: string, text: string): ChangedFile {
  const data = Buffer.from(text);
  return { path, content: data.toString('base64'), mode: '100644', bytes: data.length };
}

test('materializes a pinned policy, verifies the candidate archive and pushes only the work ref', async (t) => {
  const { origin, project, baseSha, spool, work } = fixture(t);
  const { instructions } = await work.prepare(project, runId, baseSha);
  assert.equal(instructions, 'Use the fictional account.\n');
  assert.equal(readFileSync(join(spool, runId, 'verify.sh'), 'utf8'), verifier);

  const file = 'docs/neon-poc/status.md';
  const sha = work.create(runId, baseSha, [change(file, 'Status: Available\n')]);
  work.stageVerification(runId, sha);
  const archive = join(spool, runId, 'candidate.tar');
  assert.equal(command(origin, 'tar', '-xOf', archive, file), 'Status: Available');
  await work.push(project, runId, sha, 'neon/issue-7');
  assert.equal(command(origin, 'git', 'rev-parse', 'refs/heads/neon/issue-7'), sha);
  assert.equal(command(origin, 'git', 'rev-parse', 'refs/heads/main'), baseSha);
  assert.equal(command(origin, 'git', 'show', `${sha}:${file}`), 'Status: Available');
});

test('rejects candidate changes outside the Markdown boundary and a rewritten verification archive', async (t) => {
  const { project, baseSha, work } = fixture(t, 'docs/neon-poc/status.md export-ignore\n');
  assert.throws(() => checkChanges([change('scripts/neon-verify.sh', 'echo fake')]), /outside/);
  assert.throws(() => checkChanges([
    { ...change('docs/neon-poc/link.md', '/tmp/other'), mode: '120000' },
  ]), /regular text files/);
  await assert.rejects(() => work.prepare(project, runId, baseSha), /export attributes/);
});
