import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkChanges, type CandidateWork } from '../src/candidate.js';
import { parseControlConfig, type ControlConfig } from '../src/config.js';
import {
  GitHubTransportError, type Comment, type GitHubPort, type Pull, type PullDraft,
} from '../src/github.js';
import { State } from '../src/state.js';
import type { WorkerRequest, WorkerResponse } from '../src/worker/index.js';
import type { Change } from '../src/worker/protocol.js';
import { Controller } from '../src/workflow.js';

const repoId = 42;
const operator = 17;
const issueNumber = 21;
const baseSha = 'a'.repeat(40);
const candidateSha = 'b'.repeat(40);
const branch = 'neon/issue-21';

type Start = Extract<WorkerRequest, { op: 'start' }>;
type VerifyStart = Extract<WorkerRequest, { op: 'verifyStart' }>;
type Finished = Extract<WorkerResponse, { state: 'finished' }>;

const validChange = (text: string): Change => ({
  path: 'docs/neon-poc/status.md',
  mode: '100644',
  content: Buffer.from(text).toString('base64'),
  bytes: Buffer.byteLength(text),
});

class FixtureGithub implements GitHubPort {
  readonly comments: Comment[] = [];
  readonly pulls = new Map<string, Pull>();
  readonly branches = new Map([['main', baseSha]]);
  readonly labels: number[] = [];
  lostQuestionAck = false;
  lostPullAck = false;
  posts = 0;
  pullCreates = 0;

  constructor(private readonly now: () => number) {}

  comment(body: string, authorId = operator, authorType = 'User'): Comment {
    const id = this.comments.length + 100;
    const date = new Date(this.now()).toISOString();
    const comment = {
      id, authorId, authorType, body, createdAt: date, updatedAt: date, issueNumber,
      url: 'https://example.org/comments/' + id,
    };
    this.comments.push(comment);
    return comment;
  }

  async listComments(): Promise<Comment[]> { return this.comments.slice().reverse(); }
  async listIssueComments(): Promise<Comment[]> { return this.comments.slice().reverse(); }
  async issue() {
    return {
      number: issueNumber, title: 'Update the fictional account status', body: 'Document the selected status.',
      state: 'open' as const, isPullRequest: false, url: 'https://example.org/issues/21',
    };
  }
  async branchSha(_project: unknown, ref: string): Promise<string | null> {
    return this.branches.get(ref) ?? null;
  }
  async getOrPostComment(
    _project: unknown, _issue: number, marker: string, body: string, allowPost: boolean, beforeWrite?: () => void,
  ): Promise<Comment | null> {
    const existing = this.comments.find(comment => comment.authorType === 'Bot' && comment.body.includes(marker));
    if (existing) return existing;
    if (!allowPost) return null;
    beforeWrite?.();
    this.posts++;
    const sent = this.comment(body + '\n' + marker, 900, 'Bot');
    if (body.startsWith('Q1') && this.lostQuestionAck) {
      this.lostQuestionAck = false;
      throw new GitHubTransportError('question response lost');
    }
    return sent;
  }
  async getOrOpenPull(
    _project: unknown, draft: PullDraft, allowPost: boolean, beforeWrite?: () => void,
  ): Promise<Pull | null> {
    const existing = this.pulls.get(draft.marker);
    if (existing) return existing;
    if (!allowPost) return null;
    beforeWrite?.();
    assert.equal(draft.head, branch);
    assert.equal(draft.base, 'main');
    assert.match(draft.body, new RegExp(candidateSha));
    const headSha = this.branches.get(draft.head);
    assert.equal(headSha, candidateSha);
    const pull = { number: 31, state: 'open', headSha: headSha!, url: 'https://example.org/pull/31' };
    this.pulls.set(draft.marker, pull);
    this.pullCreates++;
    if (this.lostPullAck) {
      this.lostPullAck = false;
      throw new GitHubTransportError('pull response lost');
    }
    return pull;
  }
  async acknowledge(): Promise<void> {}
  async author() { return { name: 'neon-test[bot]', email: '9+neon-test[bot]@example.org' }; }
  async labelReview(_project: unknown, pull: number): Promise<void> { this.labels.push(pull); }
  async git(): Promise<string> { throw new Error('Tests must not use a remote Git transport'); }
  // The POC flow never touches issues other than its own: these exist for the lot flow.
  async listIssuesByLabel(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async getOrCreateIssue(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async updateIssue(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async pull(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async mergePull(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async ensureIntegration(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async contains(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async fastForward(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async listOpenedIssues(): Promise<never> { throw new Error('Not used by the POC flow'); }
  async getOrCreateRepository(): Promise<never> { throw new Error('Not used by the POC flow'); }
}

class FixtureWorker {
  readonly starts: { request: Start; existingText?: string }[] = [];
  readonly verification: VerifyStart[] = [];
  readonly visibleText = new Map<string, string>();
  readonly files = new Map<string, Change[]>();
  private readonly finished = new Map<string, Finished>();
  private active?: Start | VerifyStart;

  readonly call = async (request: WorkerRequest): Promise<WorkerResponse> => {
    switch (request.op) {
      case 'reconcile':
        this.active = undefined;
        return { ok: true, reconciled: true };
      case 'status':
        return this.finished.get(request.attemptId) ?? {
          ok: true, state: this.active?.attemptId === request.attemptId ? 'running' : 'missing',
        };
      case 'start':
        assert.equal(this.active, undefined, 'new model starts only after the preceding worker exits');
        this.active = request;
        this.starts.push({ request, existingText: this.visibleText.get(request.runId) });
        return { ok: true, state: 'running' };
      case 'verifyStart':
        assert.equal(this.active, undefined);
        this.active = request;
        this.verification.push(request);
        return { ok: true, state: 'running' };
      case 'checkStart':
      case 'playStart':
      case 'installStart':
      case 'picture':
        throw new Error('The POC flow runs one verifier, no contract check');
      case 'candidate':
        assert.equal(this.active, undefined);
        return { ok: true, files: this.files.get(request.runId) ?? [] };
      case 'stop':
        this.active = undefined;
        return { ok: true, state: 'missing' };
    }
  };

  complete(result: Finished['result']) {
    assert.ok(this.active, 'an operation must be active before completion');
    this.finished.set(this.active.attemptId, { ok: true, state: 'finished', result });
    this.active = undefined;
  }
}

function harness(t: TestContext, fixture = false) {
  const directory = mkdtempSync(join(tmpdir(), 'neon-controller-'));
  const config: ControlConfig = parseControlConfig({
    mode: 'live', statePath: join(directory, 'state.sqlite3'), spoolPath: join(directory, 'spool'),
    workerSocket: join(directory, 'worker.sock'), workspacePath: join(directory, 'workspace'),
    appId: 1, installationId: 2, privateKeyPath: join(directory, 'unused.pem'), pollMs: 5000,
    projects: [{
      id: repoId, owner: 'Example', name: 'example-app', baseRef: 'main', policySha: baseSha,
      issueNumbers: [issueNumber], actorIds: [operator], publish: true,
      ...(fixture ? { quotaFixtureIssue: issueNumber } : {}),
    }],
  });
  let time = Date.parse('2026-01-02T00:00:00Z');
  const now = () => time;
  const advance = (ms = 1000) => { time += ms; };
  const gh = new FixtureGithub(now);
  const worker = new FixtureWorker();
  const events: string[] = [];
  const pushes: { runId: string; sha: string; ref: string }[] = [];
  const work: CandidateWork = {
    async prepare(_project, _runId, sha) {
      assert.equal(sha, baseSha);
      return { instructions: 'Only use the fictional account.' };
    },
    create(_runId, sha, files) {
      assert.equal(sha, baseSha);
      checkChanges(files);
      return candidateSha;
    },
    stageVerification(_runId, sha) { assert.equal(sha, candidateSha); },
    async prepareRead() { throw new Error('The POC flow reads no contract v2'); },
    pathExists() { throw new Error('The POC flow checks no reference'); },
    read() { throw new Error('The POC flow reads no file'); },
    async push(_project, runId, sha, ref) {
      pushes.push({ runId, sha, ref });
      gh.branches.set(ref, sha);
    },
    stats() { throw new Error('The POC flow measures no change'); },
    async update() { throw new Error('The POC flow follows no integration branch'); },
    async contains() { throw new Error('The POC flow proves no merge'); },
    async recordJournal() { throw new Error('The POC flow writes no journal'); },
    blank() { throw new Error('The POC flow has a repository'); },
    async firstCommit() { throw new Error('The POC flow has a repository'); },
    async pushFirst() { throw new Error('The POC flow has a repository'); },
    async stageApp() { throw new Error('The POC flow puts nothing online'); },
  };
  let state = new State(config.statePath);
  const createController = () => new Controller(config, state, gh, worker.call, work, event => {
    events.push(event);
  }, now);
  let control = createController();
  const restart = () => {
    state.close();
    state = new State(config.statePath);
    control = createController();
  };
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    advance, gh, worker, pushes, events, restart,
    state: () => state,
    tick: () => control.tick(),
  };
}

test('recovers a clarification and a PR across lost acknowledgments and comment replay', async (t) => {
  const h = harness(t);
  await h.tick();
  h.advance();
  h.gh.comment('/neon start', 999);
  h.gh.comment('> /neon start');
  await h.tick();
  assert.equal(h.worker.starts.length, 0);

  h.advance();
  const start = h.gh.comment('/neon start');
  await h.tick();
  const runId = h.worker.starts[0]!.request.runId;
  h.worker.complete({ outcome: 'needs_input', message: 'Should it be Ready or Available?', sessionId: 'native-codex' });
  h.gh.lostQuestionAck = true;
  h.advance();
  await h.tick();
  assert.equal(h.gh.posts, 1);
  assert.equal(h.state().getQuestion(runId)?.publicationCommentId, undefined);
  assert.equal(h.state().getEffect(runId, 'question-Q1')?.status, 'uncertain');

  h.advance();
  const answer = h.gh.comment('/neon answer Q1 Use Available.');
  h.restart();
  await h.tick();
  assert.equal(h.state().getInbox(repoId, answer.id)?.decision, 'deferred_answer');
  assert.equal(h.worker.starts.length, 1);
  h.advance(125_000);
  await h.tick();
  const resumed = h.worker.starts[1]!.request;
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.resumeId, 'native-codex');
  assert.match(resumed.prompt, /Use Available\./);
  assert.equal(h.gh.posts, 1);
  assert.equal(h.state().getInbox(repoId, start.id)?.runId, runId);
  assert.equal(h.state().getInbox(repoId, answer.id)?.decision, 'accepted');

  h.worker.files.set(runId, [validChange('Status: Available\n')]);
  h.worker.complete({ outcome: 'candidate', message: 'Updated the documentation.' });
  await h.tick();
  assert.equal(h.worker.verification[0]?.sha, candidateSha);
  h.worker.complete({ outcome: 'verification', sha: candidateSha, passed: true });
  await h.tick();
  assert.deepEqual(h.pushes, [{ runId, sha: candidateSha, ref: branch }]);
  h.gh.lostPullAck = true;
  await h.tick();
  assert.equal(h.gh.pullCreates, 1);
  assert.equal(h.state().getRun(runId)?.prNumber, undefined);
  assert.equal(h.state().getEffect(runId, 'pull')?.status, 'uncertain');

  h.restart();
  h.advance(125_000);
  await h.tick();
  await h.tick();
  assert.equal(h.gh.pullCreates, 1);
  assert.equal(h.pushes.length, 1);
  assert.equal(h.worker.starts.length, 2);
  assert.equal(h.state().getRun(runId)?.status, 'pr_open');
  assert.equal(h.state().getRun(runId)?.prNumber, 31);
  assert.deepEqual(h.gh.labels, [31]);
  assert.equal(h.gh.branches.get('main'), baseSha);
});

test('terminal Codex quota transfers the same checkout and partial work to a fresh Claude session', async (t) => {
  const h = harness(t, true);
  await h.tick();
  h.advance();
  h.gh.comment('/neon start');
  await h.tick();
  const { request } = h.worker.starts[0]!;
  assert.equal(request.provider, 'codex');
  assert.equal(request.quotaFixture, true);
  h.worker.visibleText.set(request.runId, 'Partial wording from Codex');
  h.worker.complete({ outcome: 'quota', message: 'Terminal quota', sessionId: 'codex-no-cross-provider-resume' });
  h.advance();
  await h.tick();
  const claude = h.worker.starts[1]!;
  assert.equal(claude.request.provider, 'claude');
  assert.equal(claude.request.quotaFixture, false);
  assert.equal(claude.request.runId, request.runId);
  assert.equal(claude.request.baseSha, request.baseSha);
  assert.equal(claude.request.resumeId, undefined);
  assert.equal(claude.existingText, 'Partial wording from Codex');
  assert.ok(h.events.includes('provider_fallback'));

  h.worker.files.set(request.runId, [validChange('Partial wording from Codex, finished by Claude.\n')]);
  h.worker.complete({ outcome: 'candidate', message: 'Completed in the same checkout.' });
  await h.tick();
  h.worker.complete({ outcome: 'verification', sha: candidateSha, passed: true });
  await h.tick();
  await h.tick();
  assert.equal(h.state().getRun(request.runId)?.status, 'pr_open');
  assert.equal(h.gh.pullCreates, 1);
});

test('a stopped worker and a transient failure retry Codex without discarding partial changes', async (t) => {
  const h = harness(t);
  await h.tick();
  h.advance();
  h.gh.comment('/neon start');
  await h.tick();
  const runId = h.worker.starts[0]!.request.runId;
  h.worker.visibleText.set(runId, 'Partial wording before restart');
  h.restart();
  await h.tick();
  assert.equal(h.state().listAttempts(runId)[0]?.outcome, 'interrupted');
  assert.equal(h.worker.starts.length, 1);
  h.advance(65_000);
  await h.tick();
  assert.equal(h.worker.starts[1]?.request.runId, runId);
  assert.equal(h.worker.starts[1]?.existingText, 'Partial wording before restart');

  h.worker.complete({ outcome: 'retry', message: 'Transient provider failure' });
  await h.tick();
  h.advance(65_000);
  await h.tick();
  assert.deepEqual(h.worker.starts.map(({ request }) => request.provider), ['codex', 'codex', 'codex']);
  assert.ok(!h.events.includes('provider_fallback'));
  assert.equal(h.gh.pullCreates, 0);
});

test('a red check exhausts correction budget with no push or PR', async (t) => {
  const h = harness(t);
  await h.tick();
  h.advance();
  h.gh.comment('/neon start');
  await h.tick();
  const runId = h.worker.starts[0]!.request.runId;
  h.worker.files.set(runId, [validChange('Invalid fictional documentation\n')]);
  for (let attempt = 0; attempt < 2; attempt++) {
    h.worker.complete({ outcome: 'candidate', message: 'Ready to verify.' });
    await h.tick();
    h.worker.complete({ outcome: 'verification', sha: candidateSha, passed: false });
    await h.tick();
  }
  assert.equal(h.state().getRun(runId)?.status, 'blocked');
  assert.equal(h.pushes.length, 0);
  assert.equal(h.gh.pullCreates, 0);
});

test('an out-of-scope edit cannot reach the verifier or publisher', async (t) => {
  const h = harness(t);
  await h.tick();
  h.advance();
  h.gh.comment('/neon start');
  await h.tick();
  const runId = h.worker.starts[0]!.request.runId;
  h.worker.files.set(runId, [{ ...validChange('Outside the policy'), path: 'README.md' }]);
  h.worker.complete({ outcome: 'candidate', message: 'Ready to verify.' });
  await h.tick();
  assert.equal(h.state().getRun(runId)?.status, 'blocked');
  assert.equal(h.worker.verification.length, 0);
  assert.equal(h.pushes.length, 0);
  assert.equal(h.gh.pullCreates, 0);
});
