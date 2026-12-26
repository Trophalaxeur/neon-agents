import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CandidateRejected, GitCandidateWork, checkChanges, storyPolicy, type ChangedFile } from '../src/candidate.js';
import { projectSchema, type Project } from '../src/config.js';
import { integrationBranch, type GitHubPort } from '../src/github.js';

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
  writeFileSync(join(origin, 'docs/Notes de réunion.md'), 'Nothing yet\n');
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
  const localTransport: Pick<GitHubPort, 'git' | 'author'> = {
    author: async () => ({ name: 'neon-test[bot]', email: '9+neon-test[bot]@example.org' }),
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
  // What a plan may cite, by the names files really have.
  for (const path of ['docs/Notes de réunion.md', '.neon/config.json', '.neon']) assert.ok(work.pathExists(runId, baseSha, path), path);
  assert.equal(work.pathExists(runId, baseSha, 'docs/Notes.md'), false);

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

const policy = storyPolicy({ write: ['src/', 'docs/', 'scripts/'], excluded: ['.neon/', '.github/', 'scripts/neon-verify.sh'] });
const at = Date.parse('2027-01-04T08:00:00Z');

test('a story candidate keeps to its paths, may delete and add scripts, and rebuilds to the same commit', async (t) => {
  const { origin, project, baseSha, work } = fixture(t);
  await work.prepare(project, runId, baseSha);
  for (const path of ['.neon/config.json', '.github/ci.yml', 'scripts/neon-verify.sh', 'README.md', 'src/../AGENTS.md', '/etc/passwd']) {
    assert.throws(() => checkChanges([change(path, 'x')], policy), CandidateRejected, path);
  }
  assert.throws(() => checkChanges([change('src/a.ts', 'a'), change('src/A.ts', 'b')], policy), /repeats/);
  assert.throws(() => checkChanges([{ ...change('src/link.ts', 'x'), mode: '120000' }], policy), /regular text files/);
  assert.throws(() => checkChanges([{ path: 'src/logo.png', content: 'AAE=', mode: '100644', bytes: 2 }], policy), /not UTF-8/);
  assert.throws(() => checkChanges([], policy), /no file/);
  assert.throws(() => checkChanges(Array.from({ length: 61 }, (_, index) => change('src/' + index + '.ts', 'x')), policy), /61 files/);

  const files: ChangedFile[] = [
    { ...change('scripts/run.sh', '#!/bin/sh\n'), mode: '100755' }, change('src/empty.ts', ''),
    { path: 'docs/neon-poc/status.md', content: null, mode: '100644', bytes: 0 },
  ];
  const options = { message: 'US1: statistics', at };
  const sha = work.create(runId, baseSha, files, policy, options);
  assert.equal(work.create(runId, baseSha, files, policy, options), sha, 'a restart builds the same commit');
  assert.deepEqual(work.stats(runId, baseSha, sha).map(({ path, lines }) => [path, lines]),
    [['docs/neon-poc/status.md', 1], ['scripts/run.sh', 1], ['src/empty.ts', 0]]);
  await work.push(project, runId, sha, 'neon/lot-pilote/v1-us1');
  assert.match(command(origin, 'git', 'ls-tree', '-r', sha), /100755 blob \w+\tscripts\/run\.sh/);
});

/** Moves the integration branch of the remote by one commit, as a merge from elsewhere would. */
function moveIntegration(origin: string, from: string, path: string, content: string): string {
  command(origin, 'git', 'checkout', '-q', '-B', integrationBranch, from);
  writeFileSync(join(origin, path), content);
  command(origin, 'git', 'add', '.');
  command(origin, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Other story');
  const head = command(origin, 'git', 'rev-parse', 'HEAD');
  command(origin, 'git', 'checkout', '-q', 'main');
  return head;
}

test('a candidate takes a newer integration head, unless they conflict', async (t) => {
  const { origin, project, baseSha, work } = fixture(t);
  await work.prepare(project, runId, baseSha);
  const candidate = work.create(runId, baseSha, [change('docs/neon-poc/status.md', 'Status: Available\n')], policy, { message: 'US1', at });
  const options = { message: 'Update', at };

  const other = moveIntegration(origin, baseSha, 'AGENTS.md', 'Use another account.\n');
  const updated = await work.update(project, runId, candidate, other, options);
  assert.ok(updated);
  assert.equal(await work.update(project, runId, candidate, other, options), updated, 'the same merge gives the same commit');
  assert.ok(await work.contains(project, runId, updated, other));
  assert.ok(await work.contains(project, runId, updated, candidate));
  assert.equal(await work.contains(project, runId, other, candidate), false);
  assert.deepEqual(work.stats(runId, other, updated).map(({ path }) => path), ['docs/neon-poc/status.md']);

  const conflicting = moveIntegration(origin, baseSha, 'docs/neon-poc/status.md', 'Status: Gone\n');
  assert.equal(await work.update(project, runId, candidate, conflicting, options), undefined);
});

test('the journal entry is one commit on the integration head that touches only its file, once', async (t) => {
  const { origin, project, baseSha, work } = fixture(t);
  await work.prepare(project, runId, baseSha);
  const head = moveIntegration(origin, baseSha, 'AGENTS.md', 'Use another account.\n');
  const entry = { path: '.neon/journal/lot-pilote/v1-us1.md', content: '# US1\n', message: 'journal: US1', at };
  const recorded = await work.recordJournal(project, runId, head, entry);
  assert.equal(command(origin, 'git', 'rev-parse', integrationBranch), recorded);
  assert.equal(command(origin, 'git', 'rev-parse', recorded + '^'), head);
  assert.equal(command(origin, 'git', 'diff', '--name-only', head, recorded), entry.path);
  const account = 'neon-test[bot] <9+neon-test[bot]@example.org>';
  assert.equal(command(origin, 'git', 'show', '-s', '--format=%an <%ae>|%cn <%ce>', recorded), account + '|' + account);
  assert.equal(await work.recordJournal(project, runId, recorded, entry), recorded, 'an entry already there is not written again');
  await assert.rejects(work.recordJournal(project, runId, recorded, { ...entry, path: '.neon/config.json' }), /journal entry lives under/);
  await assert.rejects(work.recordJournal(project, runId, recorded, { ...entry, path: '.neon/journal/../config.json' }));
});
