import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { TextDecoder } from 'node:util';
import type { Project, RepoContractV2 } from './config.js';
import { citedPath, repoContractSchema, repoContractV2Schema, repoPath, sha } from './config.js';
import { integrationBranch, type GitHubPort, type Repo } from './github.js';
import { mayWrite, type Rights } from './policy.js';

export interface ChangedFile {
  path: string;
  content: string | null;
  mode: string;
  bytes: number;
}

/** Inputs of a read-only preparation: the repository contract v2 and the project's role files, at `policySha`. */
export interface ReadMaterial {
  contract: RepoContractV2;
  projectRoles: Record<string, string>;
}

/** What a candidate may change; a violation refuses the whole candidate. */
export interface ChangePolicy {
  refusal(path: string): string | undefined;
  maxFiles: number;
  maxFileBytes: number;
  /** Executable files and deletions, for a policy about code rather than one folder of documents. */
  code: boolean;
}

export interface CommitOptions {
  message: string;
  /** Commit date: the same inputs give the same commit after a restart. */
  at: number;
}

/** What a candidate changes, for the proportionality rules and the review. */
export interface ChangeStat {
  path: string;
  /** Added and removed lines. */
  lines: number;
  removed: number;
}

/** What `git diff --numstat --no-renames -z` says. */
export function changeStats(numstat: Buffer | string): ChangeStat[] {
  return lines(numstat, '\0').map((row) => {
    const [added, removed, path = ''] = row.split('\t');
    return { path, lines: (Number(added) || 0) + (Number(removed) || 0), removed: Number(removed) || 0 };
  });
}

/** Text files by path. */
export type Files = Readonly<Record<string, string>>;

export interface JournalEntry extends CommitOptions {
  path: string;
  content: string;
}

export interface CandidateWork {
  prepare(project: Project, runId: string, baseSha: string): Promise<{ instructions: string }>;
  prepareRead(project: Project, runId: string, baseSha: string): Promise<ReadMaterial>;
  /** Whether a repository path exists in a commit already fetched for the run. */
  pathExists(runId: string, commit: string, path: string): boolean;
  /** The text of a file of such a commit. */
  read(runId: string, commit: string, path: string): string | undefined;
  create(runId: string, baseSha: string, files: ChangedFile[], policy?: ChangePolicy, options?: CommitOptions): string;
  stageVerification(runId: string, candidateSha: string): void;
  /** `expected` is the SHA Neon published before on that branch; without it the branch must not exist. */
  push(project: Project, runId: string, candidateSha: string, branch: string, expected?: string): Promise<void>;
  stats(runId: string, from: string, to: string): ChangeStat[];
  /** The candidate merged with a newer integration head, or undefined when they conflict. */
  update(project: Project, runId: string, candidateSha: string, head: string, options: CommitOptions): Promise<string | undefined>;
  /** Whether `commit` is reachable from `head`, both fetched if needed. */
  contains(project: Project, runId: string, head: string, commit: string): Promise<boolean>;
  /** One commit on the integration head that writes one journal file; returns the head that carries it. */
  recordJournal(project: Project, runId: string, head: string, entry: JournalEntry): Promise<string>;
  /** Leaves the archive of a commit to the test environment, as `<name>/<commit>.tar`. */
  stageApp(project: Project, runId: string, commit: string, name: string): Promise<void>;
  /** A checkout for the agents of a run that has no repository yet; returns its only commit. */
  blank(runId: string, files: Files, options: CommitOptions): string;
  /** The first commit of a repository: the same files, message and date give the same one again. */
  firstCommit(repo: Repo, runId: string, files: Files, options: CommitOptions): Promise<string>;
  /** Pushes it, which the remote refuses once the repository has a commit. */
  pushFirst(repo: Repo, runId: string, commit: string): Promise<void>;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** A candidate outside its boundary; the message may be shown to the dev role, so it names the path. */
export class CandidateRejected extends Error {}

const pocPolicy: ChangePolicy = {
  refusal: (path) => /^docs\/neon-poc\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.md$/.test(path)
    ? undefined : 'The candidate changes a path outside the Markdown policy or repeats a path.',
  maxFiles: 12, maxFileBytes: 32_768, code: false,
};

/** `own`: files the change may hold because Neon wrote them, not the agent. */
export function storyPolicy(rights: Rights, own: readonly string[] = []): ChangePolicy {
  return {
    refusal: (path) => mayWrite(rights, path) || own.includes(path) ? undefined : path + ' is outside the paths this story may write.',
    maxFiles: 60, maxFileBytes: 262_144, code: true,
  };
}

/** The journal is Neon's own record: the controller writes it, a candidate never does. */
export const journalDir = '.neon/journal/';

export function checkChanges(files: ChangedFile[], policy: ChangePolicy = pocPolicy): ChangedFile[] {
  if (files.length === 0 || files.length > policy.maxFiles) {
    throw new CandidateRejected(files.length ? 'The candidate changes ' + files.length + ' files; the limit is ' + policy.maxFiles + '.'
      : 'The candidate changes no file.');
  }
  const seen = new Set<string>();
  for (const file of files) {
    const path = repoPath.safeParse(file.path);
    const refusal = path.success ? policy.refusal(file.path) : JSON.stringify(file.path.slice(0, 120)) + ' is not a path Neon accepts.';
    if (refusal || seen.has(file.path.toLowerCase())) {
      throw new CandidateRejected(refusal ?? 'The candidate repeats a path.');
    }
    seen.add(file.path.toLowerCase());
    const regular = file.mode === '100644' || (policy.code && file.mode === '100755');
    // The worker reports a deletion as a regular file without content.
    if (policy.code && regular && file.content === null && file.bytes === 0) continue;
    if (!regular || file.content === null || (file.bytes <= 0 && !policy.code) ||
        file.bytes > policy.maxFileBytes || file.content.length > policy.maxFileBytes * 2) {
      throw new CandidateRejected('Only regular text files of at most ' + policy.maxFileBytes + ' bytes are supported: ' + file.path + '.');
    }
    const decoded = Buffer.from(file.content, 'base64');
    if (decoded.length !== file.bytes || decoded.toString('base64') !== file.content) {
      throw new CandidateRejected('The candidate file does not match its reported length or encoding.');
    }
    try {
      if (decoder.decode(decoded).includes('\0')) throw new Error('NUL byte');
    } catch {
      throw new CandidateRejected('The candidate contains a file that is not UTF-8 text: ' + file.path + '.');
    }
  }
  return files;
}

const safeGitEnv = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd: string, args: string[], input?: string, env: Record<string, string> = {}): Buffer {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], {
    cwd, env: { ...safeGitEnv, ...env }, input, timeout: 45_000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function commitDates(at: number): Record<string, string> {
  const date = '@' + Math.floor(at / 1000) + ' +0000';
  return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
}

function lines(data: Buffer | string, separator = '\n'): string[] {
  return data.toString().split(separator).filter(Boolean);
}

function exportAtomically(path: string, data: Buffer): void {
  const temp = path + '.tmp';
  rmSync(temp, { force: true });
  writeFileSync(temp, data, { mode: 0o640, flag: 'wx', flush: true });
  chmodSync(temp, 0o640);
  renameSync(temp, path);
  const directory = openSync(dirname(path), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function safeParent(cwd: string, child: string): void {
  const pieces = relative(cwd, dirname(child)).split('/');
  let dir = cwd;
  for (const piece of pieces) {
    dir = join(dir, piece);
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new CandidateRejected('A candidate ancestor is not a directory.');
  }
}

export class GitCandidateWork implements CandidateWork {
  constructor(
    private readonly gh: GitHubPort,
    private readonly workspace: string,
    private readonly spool: string,
    /** Where the test environment reads its archives. */
    private readonly appsSpool?: string,
  ) {}

  private paths(runId: string) {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('Invalid run identifier');
    return { local: join(this.workspace, runId), spool: join(this.spool, runId) };
  }

  /** Commits carry the account Neon writes with: on GitHub, a made-up address can belong to somebody else. */
  private async sign(project: Repo, local: string): Promise<void> {
    const { name, email } = await this.gh.author(project);
    git(local, ['config', 'user.name', name]);
    git(local, ['config', 'user.email', email]);
  }

  /** Fetches the base and the policy commit into the run's local repository, once. */
  private async materialize(project: Project, runId: string, baseSha: string) {
    sha.parse(baseSha);
    const paths = this.paths(runId);
    if (!existsSync(paths.local)) {
      const temp = mkdtempSync(join(this.workspace, 'prepare-'));
      try {
        git(temp, ['init', '--quiet']);
        await this.gh.git(project, ['fetch', baseSha], temp);
        if (git(temp, ['rev-parse', 'FETCH_HEAD']).toString().trim() !== baseSha) throw new Error('Base SHA mismatch');
        git(temp, ['update-ref', 'refs/heads/neon-base', baseSha]);
        await this.gh.git(project, ['fetch', project.policySha], temp);
        if (git(temp, ['rev-parse', 'FETCH_HEAD']).toString().trim() !== project.policySha) throw new Error('Policy SHA mismatch');
        git(temp, ['checkout', '--quiet', '--detach', baseSha]);
        renameSync(temp, paths.local);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
    const localBase = git(paths.local, ['rev-parse', 'refs/heads/neon-base']).toString().trim();
    if (localBase !== baseSha) throw new Error('Persistent base SHA mismatch');
    await this.sign(project, paths.local);
    return paths;
  }

  private exportBase(paths: { local: string; spool: string }, baseSha: string): void {
    mkdirSync(paths.spool, { recursive: true, mode: 0o750 });
    if (!existsSync(join(paths.spool, 'base.bundle'))) {
      this.exportTree(paths.local, baseSha);
      const bundle = git(paths.local, ['bundle', 'create', '-', 'refs/heads/neon-base']);
      exportAtomically(join(paths.spool, 'base.bundle'), bundle);
    }
  }

  async prepare(project: Project, runId: string, baseSha: string): Promise<{ instructions: string }> {
    const paths = await this.materialize(project, runId, baseSha);
    const contract = repoContractSchema.parse(JSON.parse(git(paths.local, ['show', project.policySha + ':.neon/config.json']).toString()));
    const instructions = git(paths.local, ['show', project.policySha + ':' + contract.instructions]);
    const verifier = git(paths.local, ['show', project.policySha + ':scripts/neon-verify.sh']);
    if (!instructions.length || instructions.length > 32_768 || !verifier.length || verifier.length > 32_768) {
      throw new Error('Project policy files are empty or too large');
    }
    this.exportBase(paths, baseSha);
    exportAtomically(join(paths.spool, 'verify.sh'), verifier);
    return { instructions: decoder.decode(instructions) };
  }

  async prepareRead(project: Project, runId: string, baseSha: string): Promise<ReadMaterial> {
    const paths = await this.materialize(project, runId, baseSha);
    const policy = (path: string) => {
      const data = git(paths.local, ['show', project.policySha + ':' + path]);
      if (!data.length || data.length > 32_768) throw new Error('Project policy file is empty or too large: ' + path);
      return decoder.decode(data);
    };
    const contract = repoContractV2Schema.parse(JSON.parse(policy('.neon/config.json')));
    const projectRoles: Record<string, string> = {};
    for (const name of contract.roles) projectRoles[name] = policy('.neon/roles/' + name + '/ROLE.md');
    this.exportBase(paths, baseSha);
    return { contract, projectRoles };
  }

  pathExists(runId: string, commit: string, path: string): boolean {
    sha.parse(commit);
    citedPath.parse(path);
    try {
      git(this.paths(runId).local, ['cat-file', '-e', commit + ':' + path]);
      return true;
    } catch {
      // cat-file exits non-zero for a missing path: that is the answer, not a failure.
      return false;
    }
  }

  read(runId: string, commit: string, path: string): string | undefined {
    return this.pathExists(runId, commit, path) ? decoder.decode(git(this.paths(runId).local, ['show', commit + ':' + path])) : undefined;
  }

  create(runId: string, baseSha: string, files: ChangedFile[], policy: ChangePolicy = pocPolicy,
    options: CommitOptions = { message: 'docs: apply Neon POC task', at: Date.now() }): string {
    const { local } = this.paths(runId);
    checkChanges(files, policy);
    git(local, ['reset', '--hard', baseSha]);
    git(local, ['clean', '-ffd']);
    for (const file of files) {
      const target = join(local, file.path);
      safeParent(local, target);
      // lstat also catches a dangling symlink, which existsSync alone skips.
      try {
        if (!lstatSync(target).isFile()) throw new CandidateRejected('A candidate target is not a regular file.');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (file.content === null) {
        git(local, ['rm', '--quiet', '--', file.path]);
        continue;
      }
      const mode = file.mode === '100755' ? 0o755 : 0o644;
      writeFileSync(target, Buffer.from(file.content, 'base64'), { mode });
      chmodSync(target, mode);
      git(local, ['add', '--', file.path]);
    }
    const edited = lines(git(local, ['diff', '--cached', '--name-only', '--no-renames', '-z', baseSha]), '\0');
    if (edited.length !== files.length || edited.some((path) => !files.some((file) => file.path === path))) {
      throw new CandidateRejected('The staged file set differs from the checked candidate.');
    }
    for (const file of files) {
      if (file.content === null) continue;
      const blob = git(local, ['show', ':' + file.path]);
      if (!blob.equals(Buffer.from(file.content, 'base64'))) throw new CandidateRejected('Git attributes rewrote a candidate file.');
    }
    git(local, ['-c', 'commit.gpgSign=false', 'commit', '--quiet', '-F', '-'], options.message, commitDates(options.at));
    return sha.parse(git(local, ['rev-parse', 'HEAD']).toString().trim());
  }

  stageVerification(runId: string, candidateSha: string): void {
    const {local, spool} = this.paths(runId);
    exportAtomically(join(spool, 'candidate.tar'), this.exportTree(local, candidateSha));
  }

  async stageApp(project: Project, runId: string, commit: string, name: string): Promise<void> {
    if (!this.appsSpool) throw new Error('No spool for the test environment');
    const { local } = this.paths(runId);
    await this.fetch(project, local, commit);
    const dir = join(this.appsSpool, name);
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    for (const file of readdirSync(dir)) if (file !== commit + '.tar') rmSync(join(dir, file));
    exportAtomically(join(dir, commit + '.tar'), this.exportTree(local, commit));
  }

  private exportTree(local: string, commit: string): Buffer {
    sha.parse(commit);
    const tree = git(local, ['ls-tree', '-r', '-z', commit]).toString().split('\0').filter(Boolean);
    const paths = tree.map((line) => {
      const pathStart = line.indexOf('\t');
      if (!/^(100644|100755) blob /.test(line) || pathStart < 0) {
        throw new CandidateRejected('The POC checkout requires regular files and no submodules or symlinks.');
      }
      return line.slice(pathStart + 1);
    });
    if (!paths.length) throw new CandidateRejected('Empty Git export.');
    const attrPaths = new Set(paths);
    for (const path of paths) {
      let parent = dirname(path);
      while (parent !== '.') {
        attrPaths.add(parent);
        parent = dirname(parent);
      }
    }
    const attrs = git(local, ['check-attr', '--source=' + commit, '-z', '--stdin', 'export-ignore', 'export-subst'], [...attrPaths].join('\0') + '\0')
      .toString().split('\0');
    for (let index = 2; index < attrs.length; index += 3) {
      if (attrs[index] !== 'unspecified' && attrs[index] !== 'unset') {
        throw new CandidateRejected('Git export attributes can omit or rewrite files in the tested snapshot.');
      }
    }
    return git(local, ['archive', '--format=tar', commit]);
  }

  async push(project: Project, runId: string, candidateSha: string, branch: string, expected?: string): Promise<void> {
    const { local } = this.paths(runId);
    await this.gh.git(project, ['push', sha.parse(candidateSha), branch, ...(expected ? [sha.parse(expected)] : [])], local);
  }

  stats(runId: string, from: string, to: string): ChangeStat[] {
    const { local } = this.paths(runId);
    return changeStats(git(local, ['diff', '--numstat', '--no-renames', '-z', sha.parse(from), sha.parse(to)]));
  }

  /** Brings a commit into the run's repository unless it is there already. */
  private async fetch(project: Project, local: string, commit: string): Promise<void> {
    sha.parse(commit);
    try {
      git(local, ['cat-file', '-e', commit + '^{commit}']);
    } catch {
      // Absent locally: that is what the fetch is for.
      await this.gh.git(project, ['fetch', commit], local);
    }
  }

  async update(project: Project, runId: string, candidateSha: string, head: string, options: CommitOptions): Promise<string | undefined> {
    const { local } = this.paths(runId);
    await this.sign(project, local);
    await this.fetch(project, local, candidateSha);
    await this.fetch(project, local, head);
    let tree: string;
    try {
      tree = sha.parse(git(local, ['merge-tree', '--write-tree', sha.parse(candidateSha), head]).toString().split('\n')[0]);
    } catch (error) {
      // Exit status 1 means conflicts; anything else is a failure.
      if ((error as { status?: unknown }).status === 1) return undefined;
      throw error;
    }
    return sha.parse(git(local, ['commit-tree', tree, '-p', candidateSha, '-p', head], options.message, commitDates(options.at)).toString().trim());
  }

  async contains(project: Project, runId: string, head: string, commit: string): Promise<boolean> {
    const { local } = this.paths(runId);
    await this.fetch(project, local, head);
    try {
      git(local, ['merge-base', '--is-ancestor', sha.parse(commit), head]);
      return true;
    } catch {
      // Not an ancestor, or a commit that is not in the history of the head at all: no proof either way.
      return false;
    }
  }

  private freshIndex(local: string): { GIT_INDEX_FILE: string } {
    return { GIT_INDEX_FILE: join(local, '.git', 'neon-index-' + randomUUID()) };
  }

  /** The tree of an index once these files are in it. */
  private writeTree(local: string, files: Files, index: { GIT_INDEX_FILE: string }): string {
    for (const [path, content] of Object.entries(files)) {
      const blob = git(local, ['hash-object', '-w', '--stdin'], content).toString().trim();
      git(local, ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + path], undefined, index);
    }
    return git(local, ['write-tree'], undefined, index).toString().trim();
  }

  private rootCommit(local: string, files: Files, { message, at }: CommitOptions, identity: Record<string, string> = {}): string {
    const index = this.freshIndex(local);
    try {
      return sha.parse(git(local, ['commit-tree', this.writeTree(local, files, index)], message, { ...commitDates(at), ...identity }).toString().trim());
    } finally {
      rmSync(index.GIT_INDEX_FILE, { force: true });
    }
  }

  blank(runId: string, files: Files, options: CommitOptions): string {
    const paths = this.paths(runId);
    mkdirSync(paths.local, { recursive: true, mode: 0o700 });
    git(paths.local, ['init', '--quiet']);
    // This commit never leaves the machine.
    const commit = this.rootCommit(paths.local, files, options, {
      GIT_AUTHOR_NAME: 'Neon', GIT_AUTHOR_EMAIL: 'neon@localhost', GIT_COMMITTER_NAME: 'Neon', GIT_COMMITTER_EMAIL: 'neon@localhost',
    });
    git(paths.local, ['update-ref', 'refs/heads/neon-base', commit]);
    this.exportBase(paths, commit);
    return commit;
  }

  async firstCommit(repo: Repo, runId: string, files: Files, options: CommitOptions): Promise<string> {
    const { local } = this.paths(runId);
    await this.sign(repo, local);
    return this.rootCommit(local, files, options);
  }

  async pushFirst(repo: Repo, runId: string, commit: string): Promise<void> {
    await this.gh.git(repo, ['seed', sha.parse(commit)], this.paths(runId).local);
  }

  async recordJournal(project: Project, runId: string, head: string, entry: JournalEntry): Promise<string> {
    const { local } = this.paths(runId);
    repoPath.parse(entry.path.replace(/^\./, ''));
    if (!entry.path.startsWith(journalDir)) throw new Error('A journal entry lives under ' + journalDir);
    await this.fetch(project, local, head);
    // One entry per story: it is there already after a lost acknowledgement, or once an older state was restored.
    if (git(local, ['ls-tree', head, '--', entry.path]).length) return head;
    await this.sign(project, local);
    const index = this.freshIndex(local);
    try {
      git(local, ['read-tree', head], undefined, index);
      const tree = this.writeTree(local, { [entry.path]: entry.content }, index);
      const commit = git(local, ['commit-tree', tree, '-p', head], entry.message, commitDates(entry.at)).toString().trim();
      const touched = lines(git(local, ['diff-tree', '-r', '--name-only', '--no-commit-id', commit]));
      if (touched.length !== 1 || touched[0] !== entry.path) throw new Error('The journal commit touches more than its entry');
      await this.gh.git(project, ['push', sha.parse(commit), integrationBranch], local);
      return commit;
    } finally {
      rmSync(index.GIT_INDEX_FILE, { force: true });
    }
  }
}
