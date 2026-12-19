import { execFileSync } from 'node:child_process';
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { TextDecoder } from 'node:util';
import type { Project } from './config.js';
import { repoContractSchema, sha } from './config.js';
import type { GitHubPort } from './github.js';

export interface ChangedFile {
  path: string;
  content: string | null;
  mode: string;
  bytes: number;
}

export interface CandidateWork {
  prepare(project: Project, runId: string, baseSha: string): Promise<{ instructions: string }>;
  create(runId: string, baseSha: string, files: ChangedFile[]): string;
  stageVerification(runId: string, candidateSha: string): void;
  push(project: Project, runId: string, candidateSha: string, branch: string): Promise<void>;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const maxFiles = 12;
const maxFileBytes = 32_768;

class CandidateRejected extends Error {}

export function checkChanges(files: ChangedFile[]): ChangedFile[] {
  if (files.length === 0 || files.length > maxFiles) {
    throw new CandidateRejected('The candidate must change between one and twelve Markdown files.');
  }
  const seen = new Set<string>();
  for (const file of files) {
    if (!/^docs\/neon-poc\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.md$/.test(file.path) ||
        file.path.length > 200 || seen.has(file.path.toLowerCase())) {
      throw new CandidateRejected('The candidate changes a path outside the Markdown policy or repeats a path.');
    }
    seen.add(file.path.toLowerCase());
    if (file.mode !== '100644' || file.content === null || file.bytes <= 0 ||
        file.bytes > maxFileBytes || file.content.length > maxFileBytes * 2) {
      throw new CandidateRejected('Only nonempty, regular Markdown additions and edits are supported.');
    }
    const decoded = Buffer.from(file.content, 'base64');
    if (decoded.length !== file.bytes || decoded.toString('base64') !== file.content) {
      throw new CandidateRejected('The candidate file does not match its reported length or encoding.');
    }
    try {
      if (decoder.decode(decoded).includes('\0')) throw new Error('NUL byte');
    } catch {
      throw new CandidateRejected('The candidate contains a file that is not UTF-8 Markdown.');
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
  GIT_AUTHOR_NAME: 'Neon',
  GIT_AUTHOR_EMAIL: 'neon@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Neon',
  GIT_COMMITTER_EMAIL: 'neon@users.noreply.github.com',
};

function git(cwd: string, args: string[], input?: string): Buffer {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], {
    cwd, env: safeGitEnv, input, timeout: 45_000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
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
  ) {}

  private paths(runId: string) {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('Invalid run identifier');
    return { local: join(this.workspace, runId), spool: join(this.spool, runId) };
  }

  async prepare(project: Project, runId: string, baseSha: string): Promise<{ instructions: string }> {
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
    const contract = repoContractSchema.parse(JSON.parse(git(paths.local, ['show', project.policySha + ':.neon/config.json']).toString()));
    const instructions = git(paths.local, ['show', project.policySha + ':' + contract.instructions]);
    const verifier = git(paths.local, ['show', project.policySha + ':scripts/neon-verify.sh']);
    if (!instructions.length || instructions.length > 32_768 || !verifier.length || verifier.length > 32_768) {
      throw new Error('Project policy files are empty or too large');
    }
    mkdirSync(paths.spool, { recursive: true, mode: 0o750 });
    if (!existsSync(join(paths.spool, 'base.bundle'))) {
      this.exportTree(paths.local, baseSha);
      const bundle = git(paths.local, ['bundle', 'create', '-', 'refs/heads/neon-base']);
      exportAtomically(join(paths.spool, 'base.bundle'), bundle);
    }
    exportAtomically(join(paths.spool, 'verify.sh'), verifier);
    return { instructions: decoder.decode(instructions) };
  }

  create(runId: string, baseSha: string, files: ChangedFile[]): string {
    const { local } = this.paths(runId);
    checkChanges(files);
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
      writeFileSync(target, Buffer.from(file.content!, 'base64'), { mode: 0o644 });
      chmodSync(target, 0o644);
      git(local, ['add', '--', file.path]);
    }
    const edited = git(local, ['diff', '--cached', '--name-only', '-z', baseSha]).toString().split('\0').filter(Boolean);
    if (edited.length !== files.length || edited.some((path) => !files.some((file) => file.path === path))) {
      throw new CandidateRejected('The staged file set differs from the checked candidate.');
    }
    for (const file of files) {
      const blob = git(local, ['show', ':' + file.path]);
      if (!blob.equals(Buffer.from(file.content!, 'base64'))) throw new CandidateRejected('Git attributes rewrote a candidate file.');
    }
    git(local, ['-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'docs: apply Neon POC task']);
    return sha.parse(git(local, ['rev-parse', 'HEAD']).toString().trim());
  }

  stageVerification(runId: string, candidateSha: string): void {
    const {local, spool} = this.paths(runId);
    exportAtomically(join(spool, 'candidate.tar'), this.exportTree(local, candidateSha));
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

  async push(project: Project, runId: string, candidateSha: string, branch: string): Promise<void> {
    const { local } = this.paths(runId);
    await this.gh.git(project, ['push', sha.parse(candidateSha), branch], local);
  }
}
