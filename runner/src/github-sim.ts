// Simulated GitHub for the `sim` and `hybrid` modes: issues, comments and pull requests in a SQLite file,
// branches in a local bare repository. It enforces the same identities, markers and branch rules as the
// real port, counts every remote mutation and can lose the acknowledgement of one write (fault injection).
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import {
  GitHubConflictError, GitHubTransportError, checkBranch, checkIssue, checkIssueDraft, checkLabel, checkWorkBranch, markerPresent,
  orderedComments, renderedBody, repoPath, type Comment, type GitHubPort, type Issue, type IssueDraft, type IssuePatch,
  type ListedIssue, type Pull, type PullDraft, type Repo,
} from './github.js';

export const simBotId = 900;
export type SimFault = 'comment' | 'pull' | 'push' | 'issue';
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
}

interface SimDocument {
  repo: Repo;
  nextNumber: number;
  nextCommentId: number;
  issues: SimIssue[];
  comments: Comment[];
  pulls: SimPull[];
  counters: SimCounters;
  faults: SimFault[];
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
    repoPath(repo);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(join(dir, 'github.db'))) throw new Error('Simulated GitHub already exists in ' + dir);
    const remote = join(dir, 'remote.git');
    git(dir, ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    git(remote, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
    const temp = mkdtempSync(join(tmpdir(), 'neon-sim-seed-'));
    let baseSha: string;
    try {
      const work = join(temp, 'tree');
      cpSync(seed, work, { recursive: true });
      git(work, ['init', '--quiet', '--initial-branch=main']);
      git(work, ['add', '--all']);
      git(work, ['commit', '--quiet', '-m', 'Seed synthetic recette repository']);
      git(work, ['push', '--quiet', 'file://' + remote, 'main:refs/heads/main']);
      baseSha = git(work, ['rev-parse', 'HEAD']).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    const db = new DatabaseSync(join(dir, 'github.db'));
    try {
      const document: SimDocument = {
        repo, nextNumber: 1, nextCommentId: 1001, issues: [], comments: [], pulls: [],
        counters: { commentPosts: 0, pullCreates: 0, pushes: 0, labels: 0 }, faults: [],
      };
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE doc (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL) STRICT;');
      db.prepare('INSERT INTO doc VALUES (1, ?)').run(JSON.stringify(document));
    } finally {
      db.close();
    }
    return baseSha;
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
    const issue = this.read(repo).issues.find((item) => item.number === number);
    if (!issue) throw new GitHubTransportError('read issue', 404);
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
    const created = this.mutate((document) => {
      const issue: SimIssue = {
        number: document.nextNumber++, title: draft.title, body: payload, state: 'open', isPullRequest: false,
        labels: [...new Set(draft.labels)], authorId: simBotId, authorType: 'Bot',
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
    const updated = this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number && !item.isPullRequest);
      if (!issue) throw new GitHubTransportError('update issue', 404);
      if (patch.title !== undefined) issue.title = patch.title;
      if (patch.body !== undefined) issue.body = patch.body;
      if (patch.labels !== undefined) issue.labels = [...new Set(patch.labels)];
      document.counters.issueUpdates = (document.counters.issueUpdates ?? 0) + 1;
      return issue;
    });
    return this.toListed(repo, updated);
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

  async git(repo: Repo, args: string[], cwd: string): Promise<string> {
    this.read(repo);
    const [operation, first, second] = args;
    const url = 'file://' + this.remote;
    let command: string[];
    if (args.length === 2 && operation === 'fetch' && first !== undefined && shaPattern.test(first)) {
      command = ['fetch', '--no-tags', '--no-recurse-submodules', '--', url, first];
    } else if (args.length === 3 && operation === 'fetch' && first === '--depth=1' && second !== undefined) {
      const ref = shaPattern.test(second) ? second : 'refs/heads/' + checkBranch(second);
      command = ['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', url, ref];
    } else if (args.length === 3 && operation === 'push' && first !== undefined && shaPattern.test(first) && second !== undefined) {
      const ref = 'refs/heads/' + checkWorkBranch(second);
      // Same rule as the real port: an empty lease requires an absent ref.
      command = ['push', '--no-recurse-submodules', '--force-with-lease=' + ref + ':', '--', url, first + ':' + ref];
    } else {
      throw new TypeError('Unsupported GitHub git operation');
    }
    let stdout: string;
    try {
      ({ stdout } = await exec('git', [...gitConfig, ...command], { cwd, env: gitEnv, maxBuffer: 1024 * 1024, timeout: 120_000 }));
    } catch {
      throw new GitHubTransportError('git ' + operation);
    }
    if (operation === 'push') {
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
      document.issues.push({ number, title, body, state: 'open', isPullRequest: false, labels: [...new Set(labels)], authorId, authorType: 'User' });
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

  closeIssue(number: number): void {
    this.mutate((document) => {
      const issue = document.issues.find((item) => item.number === number);
      if (!issue) throw new Error('Unknown issue #' + number);
      issue.state = 'closed';
    });
  }

  /** Merges an open pull request into its base and returns the new base SHA. */
  merge(number: number, squash = false): string {
    const pull = this.read().pulls.find((item) => item.number === number);
    if (pull?.state !== 'open') throw new Error('Pull request #' + number + ' is not open');
    const temp = mkdtempSync(join(tmpdir(), 'neon-sim-merge-'));
    let mergeSha: string;
    try {
      const work = join(temp, 'clone');
      git(temp, ['clone', '--quiet', '--branch', pull.base, 'file://' + this.remote, work]);
      git(work, ['fetch', '--quiet', 'origin', 'refs/heads/' + pull.head + ':refs/remotes/origin/' + pull.head]);
      const title = 'Merge pull request #' + number + ' from ' + pull.head;
      if (squash) {
        git(work, ['merge', '--quiet', '--squash', 'origin/' + pull.head]);
        git(work, ['commit', '--quiet', '-m', title]);
      } else {
        git(work, ['merge', '--quiet', '--no-ff', '-m', title, 'origin/' + pull.head]);
      }
      git(work, ['push', '--quiet', 'origin', 'HEAD:refs/heads/' + pull.base]);
      mergeSha = git(work, ['rev-parse', 'HEAD']).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    this.mutate((document) => {
      const stored = document.pulls.find((item) => item.number === number);
      const issue = document.issues.find((item) => item.number === number);
      if (!stored || !issue) throw new Error('Pull request #' + number + ' vanished');
      Object.assign(stored, { state: 'closed', merged: true, mergeSha });
      issue.state = 'closed';
    });
    return mergeSha;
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
    const pulls = document.pulls.map((pull) => ({ ...pull, headSha: this.ref(pull.head) ?? pull.headSha }));
    return { repo: document.repo, issues: document.issues, comments: document.comments, pulls, branches,
      counters: document.counters, faults: document.faults };
  }

  /** Content of a file on a branch of the simulated remote, or null when absent. */
  fileAt(branch: string, path: string): string | null {
    try {
      return git(this.remote, ['show', 'refs/heads/' + checkBranch(branch) + ':' + path]);
    } catch {
      return null;
    }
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
      headSha: this.ref(pull.head) ?? pull.headSha,
    };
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
    const row = this.db.prepare('SELECT data FROM doc WHERE id = 1').get();
    const document = JSON.parse(String(row?.data)) as SimDocument;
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
