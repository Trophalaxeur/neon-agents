// Simulated GitHub for the `sim` and `hybrid` modes: issues, comments and pull requests in a SQLite file,
// branches in a local bare repository. It enforces the same identities, markers and branch rules as the
// real port, counts every remote mutation and can lose the acknowledgement of one write (fault injection).
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import {
  GitHubConflictError, GitHubTransportError, checkBranch, checkIssue, checkIssueDraft, checkLabel, checkRepositoryDraft, checkWorkBranch, deletedIssue,
  integrationBranch, markerPresent, orderedComments, pushArguments, renderedBody, repoPath, type Comment, type GitAuthor, type GitHubPort, type Issue,
  type IssueDraft, type IssuePatch, type ListedIssue, type MergeRequest, type OpenedIssue, type Pull, type PullDraft, type PullState, type Repo,
  type RepositoryDraft,
} from './github.js';

export const simBotId = 900;
export const simFaults = ['comment', 'pull', 'push', 'issue', 'merge', 'promote', 'repository'] as const;
export type SimFault = typeof simFaults[number];
/** Author of the issues the scenario writes, standing for the maintainer or a teammate. */
export const simHumanId = 17;

interface SimIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  isPullRequest: boolean;
  labels: string[];
  /** Absent in documents written before issues had authors: a human. */
  authorId?: number;
  authorType?: string;
  /** Absent in documents written before Neon read new issues. */
  createdAt?: string;
}

interface SimPull {
  number: number;
  head: string;
  base: string;
  authorId: number;
  authorType: string;
  body: string;
  headSha: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergeSha?: string;
}

export interface SimCounters {
  commentPosts: number;
  pullCreates: number;
  pushes: number;
  labels: number;
  /** Absent in documents written before Neon created issues. */
  issueCreates?: number;
  issueUpdates?: number;
  /** Merges by Neon, not by a human. Absent in documents written before Neon merged. */
  merges?: number;
  /** Fast-forwards of a base branch. Absent in documents written before the promotion. */
  promotions?: number;
  /** Comments with a 👀 from Neon. Absent in documents written before the receipts. */
  acknowledgements?: number;
  /** Repositories created beside this one. Absent in documents written before the front desk. */
  repositoryCreates?: number;
}

interface SimDocument {
  repo: Repo;
  description?: string;
  /** The App may not create a repository beside this one. */
  creationRefused?: boolean;
  nextNumber: number;
  nextCommentId: number;
  issues: SimIssue[];
  comments: Comment[];
  pulls: SimPull[];
  counters: SimCounters;
  faults: SimFault[];
  acknowledged?: number[];
  /** Issues the maintainer deleted, and those GitHub refuses to show. */
  deleted?: number[];
  refused?: number[];
  /** The App may only read. */
  writesRefused?: boolean;
}

export interface SimSnapshot {
  repo: Repo;
  issues: SimIssue[];
  comments: Comment[];
  pulls: SimPull[];
  branches: Record<string, string>;
  counters: SimCounters;
  faults: SimFault[];
}

const shaPattern = /^[0-9a-f]{40}$/;
const gitEnv = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Neon simulation',
  GIT_AUTHOR_EMAIL: 'sim@neon.invalid',
  GIT_COMMITTER_NAME: 'Neon simulation',
  GIT_COMMITTER_EMAIL: 'sim@neon.invalid',
};
const gitConfig = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
  '-c', 'commit.gpgSign=false'];
const exec = promisify(execFile);

function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...gitConfig, ...args], { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function readDocument(db: DatabaseSync): SimDocument {
  return JSON.parse(String(db.prepare('SELECT data FROM doc WHERE id = 1').get()?.data)) as SimDocument;
}

function documentIn(dir: string): SimDocument {
  const db = new DatabaseSync(join(dir, 'github.db'), { readOnly: true, timeout: 5000 });
  try {
    return readDocument(db);
  } finally {
    db.close();
  }
}

export class SimulatedGithub implements GitHubPort {
  private readonly db: DatabaseSync;
  private readonly remote: string;

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {
    const file = join(dir, 'github.db');
    if (!existsSync(file)) throw new Error('Simulated GitHub is not initialised in ' + dir);
    this.db = new DatabaseSync(file, { timeout: 5000 });
    this.remote = join(dir, 'remote.git');
  }

  /** Creates the simulated repository from a seed directory and returns the SHA of `main`. */
  static init(dir: string, repo: Repo, seed: string): string {
    SimulatedGithub.create(dir, repo);
    const remote = join(dir, 'remote.git');
    const temp = mkdtempSync(join(tmpdir(), 'neon-sim-seed-'));
    try {
      const work = join(temp, 'tree');
      cpSync(seed, work, { recursive: true });
      git(work, ['init', '--quiet', '--initial-branch=main']);
      git(work, ['add', '--all']);
      git(work, ['commit', '--quiet', '-m', 'Seed synthetic recette repository']);
      git(work, ['push', '--quiet', 'file://' + remote, 'main:refs/heads/main']);
      return git(work, ['rev-parse', 'HEAD']).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Creates a simulated repository without any commit. */
  static create(dir: string, repo: Repo, description = ''): void {
    repoPath(repo);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(join(dir, 'github.db'))) throw new Error('Simulated GitHub already exists in ' + dir);
    const remote = join(dir, 'remote.git');
    git(dir, ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    git(remote, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
    const db = new DatabaseSync(join(dir, 'github.db'));
    try {
      const document: SimDocument = {
        repo, description, nextNumber: 1, nextCommentId: 1001, issues: [], comments: [], pulls: [],
        counters: { commentPosts: 0, pullCreates: 0, pushes: 0, labels: 0 }, faults: [],
      };
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE doc (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL) STRICT;');
      db.prepare('INSERT INTO doc VALUES (1, ?)').run(JSON.stringify(document));
    } finally {
      db.close();
    }
  }

  close(): void {
    this.db.close();
  }

  // GitHubPort: the controller's view, with the real port's rules.

  async listComments(repo: Repo, since: string): Promise<Comment[]> {
    const document = this.read(repo);
    const from = Date.parse(since);
    return orderedComments(document.comments.filter((comment) => Date.parse(comment.updatedAt) >= from));
  }

  async listIssueComments(repo: Repo, issue: number): Promise<Comment[]> {
    checkIssue(issue);
    return orderedComments(this.read(repo).comments.filter((comment) => comment.issueNumber === issue));
  }

  async issue(repo: Repo, number: number): Promise<Issue> {
    checkIssue(number);
    const { issues, deleted, refused } = this.read(repo);
    if (refused?.includes(number)) throw new GitHubTransportError('read issue', 403);
    const issue = issues.find((item) => item.number === number);
    if (!issue) throw new GitHubTransportError('read issue', 404);
    if (deleted?.includes(number)) return deletedIssue(repo, number);
    return {
      number, state: issue.state, body: issue.body, title: issue.title, isPullRequest: issue.isPullRequest,
      url: this.url(repo, 'issues/' + number),
    };
  }

  async branchSha(repo: Repo, branch: string): Promise<string | null> {
    this.read(repo);
    return this.ref(checkBranch(branch));
  }

  async getOrPostComment(
    repo: Repo, issue: number, marker: string, body: string, allowPost: boolean, beforeWrite?: () => void,
  ): Promise<Comment | null> {
    const payload = renderedBody(body, marker);
    const matches = (await this.listIssueComments(repo, issue)).filter((comment) =>
      comment.authorId === simBotId && comment.authorType === 'Bot' && markerPresent(comment.body, marker));
    if (matches.length > 1) throw new GitHubConflictError('reconcile comment');
    if (matches[0] !== undefined || !allowPost) return matches[0] ?? null;
    await this.issue(repo, issue);
    beforeWrite?.();
    this.writable('create issue comment');
    const comment = this.addComment(issue, simBotId, 'Bot', payload);
    this.mutate((document) => { document.counters.commentPosts++; });
    this.lose('comment');
    return comment;
  }

  async getOrOpenPull(repo: Repo, draft: PullDraft, allowPost: boolean, beforeWrite?: () => void): Promise<Pull | null> {
    const head = checkWorkBranch(draft.head);
    const base = checkBranch(draft.base);
    if (head === base) throw new TypeError('Neon head and base must differ');
    const payload = renderedBody(draft.body, draft.marker);
    const sameRefs = this.read(repo).pulls.filter((pull) => pull.head === head && pull.base === base);
    const matches = sameRefs.filter((pull) =>
      pull.authorType === 'Bot' && pull.authorId === simBotId && markerPresent(pull.body, draft.marker));
    if (sameRefs.length !== matches.length || matches.length > 1) throw new GitHubConflictError('reconcile pull request');
    if (matches[0] !== undefined || !allowPost) return matches[0] ? this.toPull(repo, matches[0]) : null;
    const headSha = this.ref(head);
    if (!headSha || !this.ref(base)) throw new GitHubTransportError('create pull request', 422);
    beforeWrite?.();
    this.writable('create pull request');
    const pull = this.mutate((document) => {
      const created: SimPull = {
        number: document.nextNumber++, head, base, authorId: simBotId, authorType: 'Bot', body: payload, headSha,
        state: 'open', merged: false,
      };
      document.issues.push({ number: created.number, title: draft.title, body: payload, state: 'open', isPullRequest: true, labels: [] });
      document.pulls.push(created);
      document.counters.pullCreates++;
      return created;
    });
    this.lose('pull');
    return this.toPull(repo, pull);
  }

  async listIssuesByLabel(repo: Repo, label: string): Promise<ListedIssue[]> {
    checkLabel(label);
    return this.read(repo).issues.filter((item) => !item.isPullRequest && item.labels.includes(label))
      .map((item) => this.toListed(repo, item)).sort((left, right) => left.number - right.number);
  }

  async getOrCreateIssue(repo: Repo, draft: IssueDraft, allowPost: boolean, beforeWrite?: () => void): Promise<ListedIssue | null> {
    const payload = checkIssueDraft(draft);
    const matches = (await this.listIssuesByLabel(repo, draft.labels[0]!)).filter((issue) =>
      issue.authorId === simBotId && issue.authorType === 'Bot' && markerPresent(issue.body, draft.marker));
    if (matches.length > 1) throw new GitHubConflictError('reconcile issue');
    if (matches[0] !== undefined || !allowPost) return matches[0] ?? null;
    beforeWrite?.();
    this.writable('create issue');
    const created = this.mutate((document) => {
      const issue: SimIssue = {
        number: document.nextNumber++, title: draft.title, body: payload, state: 'open', isPullRequest: false,
        labels: [...new Set(draft.labels)], authorId: simBotId, authorType: 'Bot', createdAt: new Date(this.now()).toISOString(),
      };
      document.issues.push(issue);
      document.counters.issueCreates = (document.counters.issueCreates ?? 0) + 1;
      return issue;
    });
    this.lose('issue');
    return this.toListed(repo, created);
  }

  async updateIssue(repo: Repo, number: number, patch: IssuePatch): Promise<ListedIssue> {
    checkIssue(number);
    patch.labels?.forEach(checkLabel);
    this.read(repo);
    this.writable('update issue');
    const updated = this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number && !item.isPullRequest);
      if (!issue) throw new GitHubTransportError('update issue', 404);
      if (patch.title !== undefined) issue.title = patch.title;
      if (patch.body !== undefined) issue.body = patch.body;
      if (patch.labels !== undefined) issue.labels = [...new Set(patch.labels)];
      if (patch.closed !== undefined) issue.state = 'closed';
      document.counters.issueUpdates = (document.counters.issueUpdates ?? 0) + 1;
      return issue;
    });
    return this.toListed(repo, updated);
  }

  async pull(repo: Repo, number: number): Promise<PullState> {
    const pull = this.read(repo).pulls.find((item) => item.number === number);
    if (!pull) throw new GitHubTransportError('read pull request', 404);
    return { ...this.toPull(repo, pull), merged: pull.merged, ...(pull.mergeSha ? { mergeSha: pull.mergeSha } : {}) };
  }

  async mergePull(repo: Repo, merge: MergeRequest): Promise<void> {
    const pull = await this.pull(repo, merge.number);
    if (pull.state !== 'open') throw new GitHubTransportError('merge pull request', 405);
    if (pull.headSha !== merge.headSha) throw new GitHubTransportError('merge pull request', 409);
    this.merge(merge.number, true, merge.title + '\n\n' + merge.message);
    this.mutate((document) => { document.counters.merges = (document.counters.merges ?? 0) + 1; });
    this.lose('merge');
  }

  async ensureIntegration(repo: Repo, from: string): Promise<string> {
    this.read(repo);
    const existing = this.ref(integrationBranch);
    if (existing) return existing;
    git(this.remote, ['update-ref', 'refs/heads/' + integrationBranch, from, '0'.repeat(40)]);
    return from;
  }

  async contains(repo: Repo, head: string, commit: string): Promise<boolean> {
    this.read(repo);
    try {
      git(this.remote, ['merge-base', '--is-ancestor', commit, head]);
      return true;
    } catch {
      return false;
    }
  }

  async fastForward(repo: Repo, branch: string, commit: string): Promise<void> {
    this.read(repo);
    const from = this.ref(checkBranch(branch));
    if (!from) throw new GitHubTransportError('fast-forward branch', 404);
    if (!await this.contains(repo, commit, from)) throw new GitHubTransportError('fast-forward branch', 422);
    const messages = git(this.remote, ['log', '--format=%B', from + '..' + commit]);
    git(this.remote, ['update-ref', 'refs/heads/' + branch, commit, from]);
    // GitHub closes the issues named by the commits that reach the default branch.
    const closed = new Set([...messages.matchAll(/^Closes #([1-9]\d*)$/gm)].map((match) => Number(match[1])));
    this.mutate((document) => {
      for (const issue of document.issues) if (closed.has(issue.number)) issue.state = 'closed';
      document.counters.promotions = (document.counters.promotions ?? 0) + 1;
    });
    this.lose('promote');
  }

  async author(repo: Repo): Promise<GitAuthor> {
    this.read(repo);
    return { name: gitEnv.GIT_AUTHOR_NAME, email: gitEnv.GIT_AUTHOR_EMAIL };
  }

  async acknowledge(repo: Repo, id: number): Promise<void> {
    if (!this.read(repo).comments.some((comment) => comment.id === id)) throw new GitHubTransportError('acknowledge comment', 404);
    this.mutate((document) => {
      document.acknowledged = [...new Set(document.acknowledged).add(id)];
      document.counters.acknowledgements = document.acknowledged.length;
    });
  }

  async labelReview(repo: Repo, number: number): Promise<void> {
    this.read(repo);
    this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number);
      if (!issue) throw new GitHubTransportError('add review label', 404);
      if (!issue.labels.includes('neon:review')) issue.labels.push('neon:review');
      document.counters.labels++;
    });
  }

  async listOpenedIssues(repo: Repo, since: string): Promise<OpenedIssue[]> {
    // An edit does not move the date here: what is read again was read when it was created.
    return this.read(repo).issues.filter((item) => !item.isPullRequest && item.state === 'open' && Date.parse(item.createdAt ?? '') >= Date.parse(since))
      .map((item) => ({ ...this.toListed(repo, item), createdAt: item.createdAt! })).sort((left, right) => left.number - right.number);
  }

  /** The repositories of the account are the sibling directories of this one, each under its name. */
  async getOrCreateRepository(
    beside: Repo, draft: RepositoryDraft, allowPost: boolean, beforeWrite?: () => void,
  ): Promise<Repo | 'taken' | null> {
    checkRepositoryDraft(draft);
    if (this.read(beside).creationRefused) throw new GitHubTransportError('repository creation token', 422);
    const account = dirname(this.dir);
    const dir = join(account, draft.name);
    if (existsSync(join(dir, 'github.db'))) {
      const found = documentIn(dir);
      return found.description === draft.description ? found.repo : 'taken';
    }
    if (!allowPost) return null;
    beforeWrite?.();
    const ids = readdirSync(account).filter((name) => existsSync(join(account, name, 'github.db'))).map((name) => documentIn(join(account, name)).repo.id);
    const repo: Repo = { owner: beside.owner, name: draft.name, id: Math.max(...ids) + 1 };
    SimulatedGithub.create(dir, repo, draft.description);
    this.mutate((document) => { document.counters.repositoryCreates = (document.counters.repositoryCreates ?? 0) + 1; });
    this.lose('repository');
    return repo;
  }

  async git(repo: Repo, args: string[], cwd: string): Promise<string> {
    this.read(repo);
    const [operation, first, second] = args;
    const url = 'file://' + this.remote;
    const push = pushArguments(args, url);
    let command: string[];
    if (push) {
      command = push;
    } else if (args.length === 2 && operation === 'fetch' && first !== undefined && shaPattern.test(first)) {
      command = ['fetch', '--no-tags', '--no-recurse-submodules', '--', url, first];
    } else if (args.length === 3 && operation === 'fetch' && first === '--depth=1' && second !== undefined) {
      const ref = shaPattern.test(second) ? second : 'refs/heads/' + checkBranch(second);
      command = ['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', url, ref];
    } else {
      throw new TypeError('Unsupported GitHub git operation');
    }
    let stdout: string;
    try {
      ({ stdout } = await exec('git', [...gitConfig, ...command], { cwd, env: gitEnv, maxBuffer: 1024 * 1024, timeout: 120_000 }));
    } catch {
      throw new GitHubTransportError('git ' + operation);
    }
    if (push) {
      this.mutate((document) => { document.counters.pushes++; });
      this.lose('push');
    }
    return stdout;
  }

  // The human and the test harness: actions a maintainer or another account takes on GitHub.

  createIssue(title: string, body: string, labels: string[] = [], authorId = simHumanId): number {
    labels.forEach(checkLabel);
    return this.mutate((document) => {
      const number = document.nextNumber++;
      document.issues.push({ number, title, body, state: 'open', isPullRequest: false, labels: [...new Set(labels)], authorId, authorType: 'User',
        createdAt: new Date(this.now()).toISOString() });
      return number;
    });
  }

  /** A human edits an issue on GitHub (title, body or labels). */
  editIssue(number: number, patch: IssuePatch): void {
    this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number && !item.isPullRequest);
      if (!issue) throw new Error('Unknown issue #' + number);
      if (patch.title !== undefined) issue.title = patch.title;
      if (patch.body !== undefined) issue.body = patch.body;
      if (patch.labels !== undefined) issue.labels = [...new Set(patch.labels)];
    });
  }

  comment(issue: number, authorId: number, body: string, authorType = 'User'): Comment {
    if (!this.read().issues.some((item) => item.number === issue)) throw new Error('Unknown issue #' + issue);
    return this.addComment(issue, authorId, authorType, body);
  }

  editComment(id: number, body: string): void {
    this.mutate((document) => {
      const comment = document.comments.find((item) => item.id === id);
      if (!comment) throw new Error('Unknown comment ' + id);
      comment.body = body;
      comment.updatedAt = new Date(this.now()).toISOString();
    });
  }

  /** Closes an issue, or a pull request without merging it. */
  closeIssue(number: number): void {
    this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number);
      if (!issue) throw new Error('Unknown issue #' + number);
      issue.state = 'closed';
      const pull = document.pulls.find((item) => item.number === number);
      if (pull) pull.state = 'closed';
    });
  }

  deleteIssue(number: number): void {
    this.mutate((document) => { document.deleted = [...document.deleted ?? [], number]; });
  }

  refuseIssue(number: number): void {
    this.mutate((document) => { document.refused = [...document.refused ?? [], number]; });
  }

  showIssue(number: number): void {
    this.mutate((document) => { document.refused = document.refused?.filter((item) => item !== number); });
  }

  /** Reopens an issue, or a pull request closed without a merge. */
  reopenIssue(number: number): void {
    this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number);
      const pull = document.pulls.find((item) => item.number === number);
      if (!issue || pull?.merged) throw new Error('Cannot reopen #' + number);
      issue.state = 'open';
      if (pull) pull.state = 'open';
    });
  }

  /** A human merges a branch into another one, without a pull request. */
  mergeBranch(from: string, into: string): string {
    return this.withClone(into, (work) => { git(work, ['merge', '--quiet', '--no-ff', '-m', 'Merge ' + from, 'origin/' + checkBranch(from)]); });
  }

  /** A human commits a file straight to a branch and returns the new head. */
  commitFile(branch: string, path: string, content: string): string {
    return this.withClone(branch, (work) => {
      const file = join(work, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      git(work, ['add', '--', path]);
      git(work, ['commit', '--quiet', '-m', 'Edit ' + path]);
    });
  }

  /** Somebody takes the last commit off a branch. */
  rewindBranch(branch: string): string {
    return this.withClone(branch, (work) => { git(work, ['reset', '--quiet', '--hard', 'HEAD~1']); });
  }

  private withClone(branch: string, change: (work: string) => void): string {
    const temp = mkdtempSync(join(tmpdir(), 'neon-sim-clone-'));
    try {
      const work = join(temp, 'clone');
      git(temp, ['clone', '--quiet', '--branch', checkBranch(branch), 'file://' + this.remote, work]);
      change(work);
      git(work, ['push', '--quiet', '--force', 'origin', 'HEAD:refs/heads/' + branch]);
      return git(work, ['rev-parse', 'HEAD']).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Merges an open pull request into its base and returns the new base SHA. */
  merge(number: number, squash = false, message = ''): string {
    const pull = this.read().pulls.find((item) => item.number === number);
    if (pull?.state !== 'open') throw new Error('Pull request #' + number + ' is not open');
    const title = message || 'Merge pull request #' + number + ' from ' + pull.head;
    const mergeSha = this.withClone(pull.base, (work) => {
      git(work, ['fetch', '--quiet', 'origin', 'refs/heads/' + pull.head + ':refs/remotes/origin/' + pull.head]);
      if (squash) {
        git(work, ['merge', '--quiet', '--squash', 'origin/' + pull.head]);
        git(work, ['commit', '--quiet', '-m', title]);
      } else {
        git(work, ['merge', '--quiet', '--no-ff', '-m', title, 'origin/' + pull.head]);
      }
    });
    this.mutate((document) => {
      const stored = document.pulls.find((item) => item.number === number);
      const issue = document.issues.find((item) => item.number === number);
      if (!stored || !issue) throw new Error('Pull request #' + number + ' vanished');
      // Like GitHub, a merged pull request keeps the head it was merged with, whatever happens to its branch.
      Object.assign(stored, { state: 'closed', merged: true, mergeSha, headSha: this.ref(pull.head) ?? pull.headSha });
      issue.state = 'closed';
    });
    return mergeSha;
  }

  /** The maintainer grants the App the right to create repositories beside this one, or takes it back. */
  allowCreation(allowed: boolean): void {
    this.mutate((document) => { document.creationRefused = !allowed; });
  }

  /** The App loses its right to write issues and pull requests, or gets it back. */
  allowWrites(allowed: boolean): void {
    this.mutate((document) => { document.writesRefused = !allowed; });
  }

  /** Arms a one-shot fault: the next write of that kind succeeds remotely but its acknowledgement is lost. */
  armFault(kind: SimFault): void {
    this.mutate((document) => { document.faults.push(kind); });
  }

  snapshot(): SimSnapshot {
    const document = this.read();
    const branches: Record<string, string> = {};
    for (const line of git(this.remote, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads']).split('\n')) {
      const [name, sha] = line.split(' ');
      if (name && sha) branches[name] = sha;
    }
    const pulls = document.pulls.map((pull) => ({ ...pull, headSha: this.headOf(pull) }));
    return { repo: document.repo, issues: document.issues, comments: document.comments, pulls, branches,
      counters: document.counters, faults: document.faults };
  }

  /** The commit `main` started from, or an empty text. */
  firstCommit(): string {
    return this.ref('main') ? git(this.remote, ['rev-list', '--max-parents=0', 'refs/heads/main']).trim() : '';
  }

  /** Content of a file on a branch of the simulated remote, or null when absent. */
  fileAt(branch: string, path: string): string | null {
    try {
      return git(this.remote, ['show', 'refs/heads/' + checkBranch(branch) + ':' + path]);
    } catch {
      return null;
    }
  }

  /** Paths under a directory on a branch, sorted; empty when the branch is absent. */
  filesUnder(branch: string, directory: string): string[] {
    if (!this.ref(checkBranch(branch))) return [];
    return git(this.remote, ['ls-tree', '-r', '--name-only', 'refs/heads/' + branch, '--', directory]).split('\n').filter(Boolean).sort();
  }

  /** Commits of a branch that touch a directory, each with every file it changes. */
  commitsTouching(branch: string, directory: string): { sha: string; files: string[] }[] {
    if (!this.ref(checkBranch(branch))) return [];
    return git(this.remote, ['rev-list', 'refs/heads/' + branch, '--', directory]).split('\n').filter(Boolean)
      .map((sha) => ({ sha, files: git(this.remote, ['diff-tree', '-r', '--name-only', '--no-commit-id', sha]).split('\n').filter(Boolean) }));
  }

  private addComment(issue: number, authorId: number, authorType: string, body: string): Comment {
    return this.mutate((document) => {
      const id = document.nextCommentId++;
      const at = new Date(this.now()).toISOString();
      const comment: Comment = {
        id, authorId, authorType, body, createdAt: at, updatedAt: at, issueNumber: issue,
        url: this.url(document.repo, 'issues/' + issue + '#issuecomment-' + id),
      };
      document.comments.push(comment);
      return comment;
    });
  }

  private writable(operation: string): void {
    if (this.read().writesRefused) throw new GitHubTransportError(operation, 403);
  }

  private lose(kind: SimFault): void {
    const armed = this.mutate((document) => {
      const index = document.faults.indexOf(kind);
      if (index >= 0) document.faults.splice(index, 1);
      return index >= 0;
    });
    if (armed) throw new GitHubTransportError('simulated lost acknowledgement after ' + kind, 502);
  }

  private toListed(repo: Repo, issue: SimIssue): ListedIssue {
    return {
      number: issue.number, state: issue.state, body: issue.body, title: issue.title, isPullRequest: issue.isPullRequest,
      url: this.url(repo, 'issues/' + issue.number), labels: [...issue.labels],
      authorId: issue.authorId ?? simHumanId, authorType: issue.authorType ?? 'User',
    };
  }

  private toPull(repo: Repo, pull: SimPull): Pull {
    return {
      number: pull.number, url: this.url(repo, 'pull/' + pull.number), state: pull.state,
      headSha: this.headOf(pull),
    };
  }

  private headOf(pull: SimPull): string {
    return pull.merged ? pull.headSha : this.ref(pull.head) ?? pull.headSha;
  }

  private ref(branch: string): string | null {
    try {
      return git(this.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch]).trim();
    } catch {
      return null;
    }
  }

  private url(repo: Repo, path: string): string {
    return 'https://github.invalid/' + repo.owner + '/' + repo.name + '/' + path;
  }

  private read(repo?: Repo): SimDocument {
    const document = readDocument(this.db);
    if (repo && (repo.id !== document.repo.id || repo.owner !== document.repo.owner || repo.name !== document.repo.name)) {
      throw new GitHubConflictError('simulated repository identity');
    }
    return document;
  }

  private mutate<T>(change: (document: SimDocument) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const document = this.read();
      const result = change(document);
      this.db.prepare('UPDATE doc SET data = ? WHERE id = 1').run(JSON.stringify(document));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Every simulated repository of one account, a directory each, behind one port. A repository Neon creates joins them on
 * its first use.
 */
export class SimulatedAccount implements GitHubPort {
  private readonly repos = new Map<number, SimulatedGithub>();

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {}

  /** The repository with this name, or undefined. */
  named(name: string): { repo: Repo; gh: SimulatedGithub } | undefined {
    const dir = join(this.dir, name);
    if (!existsSync(join(dir, 'github.db'))) return undefined;
    const { repo } = documentIn(dir);
    const known = this.repos.get(repo.id);
    const gh = known ?? new SimulatedGithub(dir, this.now);
    this.repos.set(repo.id, gh);
    return { repo, gh };
  }

  names(): string[] {
    return readdirSync(this.dir).filter((name) => existsSync(join(this.dir, name, 'github.db'))).sort();
  }

  close(): void {
    for (const gh of this.repos.values()) gh.close();
  }

  private of(repo: Repo): SimulatedGithub {
    const gh = this.repos.get(repo.id) ?? this.named(repo.name)?.gh;
    if (!gh) throw new GitHubTransportError('installation token', 404);
    return gh;
  }

  listComments(repo: Repo, since: string) { return this.of(repo).listComments(repo, since); }
  listIssueComments(repo: Repo, issue: number) { return this.of(repo).listIssueComments(repo, issue); }
  issue(repo: Repo, issue: number) { return this.of(repo).issue(repo, issue); }
  branchSha(repo: Repo, branch: string) { return this.of(repo).branchSha(repo, branch); }
  getOrPostComment(...args: Parameters<GitHubPort['getOrPostComment']>) { return this.of(args[0]).getOrPostComment(...args); }
  getOrOpenPull(...args: Parameters<GitHubPort['getOrOpenPull']>) { return this.of(args[0]).getOrOpenPull(...args); }
  labelReview(repo: Repo, issue: number) { return this.of(repo).labelReview(repo, issue); }
  author(repo: Repo) { return this.of(repo).author(repo); }
  acknowledge(repo: Repo, comment: number) { return this.of(repo).acknowledge(repo, comment); }
  git(repo: Repo, args: string[], cwd: string) { return this.of(repo).git(repo, args, cwd); }
  listIssuesByLabel(repo: Repo, label: string) { return this.of(repo).listIssuesByLabel(repo, label); }
  getOrCreateIssue(...args: Parameters<GitHubPort['getOrCreateIssue']>) { return this.of(args[0]).getOrCreateIssue(...args); }
  updateIssue(...args: Parameters<GitHubPort['updateIssue']>) { return this.of(args[0]).updateIssue(...args); }
  pull(repo: Repo, number: number) { return this.of(repo).pull(repo, number); }
  mergePull(...args: Parameters<GitHubPort['mergePull']>) { return this.of(args[0]).mergePull(...args); }
  ensureIntegration(repo: Repo, from: string) { return this.of(repo).ensureIntegration(repo, from); }
  contains(repo: Repo, head: string, commit: string) { return this.of(repo).contains(repo, head, commit); }
  fastForward(repo: Repo, branch: string, commit: string) { return this.of(repo).fastForward(repo, branch, commit); }
  listOpenedIssues(repo: Repo, since: string) { return this.of(repo).listOpenedIssues(repo, since); }
  getOrCreateRepository(...args: Parameters<GitHubPort['getOrCreateRepository']>) { return this.of(args[0]).getOrCreateRepository(...args); }
}
