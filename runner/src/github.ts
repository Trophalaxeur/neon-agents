import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { App, Octokit } from "octokit";

export type Repo = { owner: string; name: string; id: number };
export type GitAuthor = { name: string; email: string };
export type Comment = {
  id: number;
  authorId: number;
  authorType: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  issueNumber: number;
  url: string;
};
export type Issue = {
  number: number;
  state: "open" | "closed";
  body: string;
  title: string;
  isPullRequest: boolean;
  url: string;
};
export type Pull = { number: number; url: string; headSha: string; state: string };
/** What GitHub says of one pull request; `mergeSha` is the commit the merge left on the base branch. */
export type PullState = Pull & { merged: boolean; mergeSha?: string };
export type MergeRequest = { number: number; headSha: string; title: string; message: string };
export type PullDraft = { head: string; base: string; marker: string; title: string; body: string };
export type ListedIssue = Issue & { labels: string[]; authorId: number; authorType: string };
export type OpenedIssue = ListedIssue & { createdAt: string };
/** `description` tells a repository Neon created from one that only has the same name: a lost acknowledgement finds it there. */
export type RepositoryDraft = { name: string; description: string };
/** The first label is the one reconciliation lists by: a lost acknowledgement finds the issue again there. */
export type IssueDraft = { marker: string; title: string; body: string; labels: string[] };
/** `closed` closes the issue, for that reason. */
export type IssuePatch = { title?: string; body?: string; labels?: string[]; closed?: "completed" | "not_planned" };

export interface GitHubPort {
  listComments(repo: Repo, since: string): Promise<Comment[]>;
  listIssueComments(repo: Repo, issue: number): Promise<Comment[]>;
  issue(repo: Repo, issue: number): Promise<Issue>;
  branchSha(repo: Repo, branch: string): Promise<string | null>;
  getOrPostComment(repo: Repo, issue: number, marker: string, body: string, allowPost: boolean, beforeWrite?: () => void): Promise<Comment | null>;
  getOrOpenPull(repo: Repo, pull: PullDraft, allowPost: boolean, beforeWrite?: () => void): Promise<Pull | null>;
  labelReview(repo: Repo, issue: number): Promise<void>;
  /** The account Neon's commits belong to. */
  author(repo: Repo): Promise<GitAuthor>;
  /** Puts a 👀 on a comment; a second call changes nothing. */
  acknowledge(repo: Repo, comment: number): Promise<void>;
  git(repo: Repo, args: string[], cwd: string): Promise<string>;
  /** Issues (not pull requests), open and closed, carrying the label. Not the Search API, which lags. */
  listIssuesByLabel(repo: Repo, label: string): Promise<ListedIssue[]>;
  getOrCreateIssue(repo: Repo, draft: IssueDraft, allowPost: boolean, beforeWrite?: () => void): Promise<ListedIssue | null>;
  /** Idempotent: the same patch twice leaves the same issue. `labels` replaces the whole set. */
  updateIssue(repo: Repo, issue: number, patch: IssuePatch): Promise<ListedIssue>;
  pull(repo: Repo, number: number): Promise<PullState>;
  /** Squash-merges a pull request whose head is still `headSha`; GitHub refuses it otherwise. */
  mergePull(repo: Repo, merge: MergeRequest): Promise<void>;
  /** Head of the integration branch, created at `from` when it does not exist yet. */
  ensureIntegration(repo: Repo, from: string): Promise<string>;
  /** Whether `commit` is `head` or one of its ancestors; an unknown commit is not. */
  contains(repo: Repo, head: string, commit: string): Promise<boolean>;
  /** Moves a branch forward to a commit of the repository; GitHub refuses anything but a fast-forward. */
  fastForward(repo: Repo, branch: string, commit: string): Promise<void>;
  /** Open issues (not pull requests) created or edited since then, oldest first. */
  listOpenedIssues(repo: Repo, since: string): Promise<OpenedIssue[]>;
  /** An empty private repository with the owner of `beside`; `taken` when another one has this name. */
  getOrCreateRepository(beside: Repo, draft: RepositoryDraft, allowPost: boolean, beforeWrite?: () => void): Promise<Repo | "taken" | null>;
}

type GitHubOptions = { appId: number; installationId: number; privateKey: string };
type Credential = { client: Octokit; token: string; expiresAt: number };

export class GitHubTransportError extends Error {
  constructor(public readonly operation: string, public readonly status?: number) {
    super(`GitHub ${operation} failed${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.name = "GitHubTransportError";
  }
}

export class GitHubRateLimitError extends GitHubTransportError {
  constructor(operation: string, status: number, public readonly retryAt: number) {
    super(operation, status);
    this.name = "GitHubRateLimitError";
  }
}

/** A deleted issue is a closed one to every flow: the maintainer wants no more of it. */
export function deletedIssue(repo: Repo, issue: number): Issue {
  return { number: issue, state: "closed", body: "", title: "", isPullRequest: false, url: `https://github.com/${repo.owner}/${repo.name}/issues/${issue}` };
}

/** GitHub answered, and said no: the next try gets the same answer, unlike an outage or a rate limit. */
export function isRefusal(error: unknown): error is GitHubTransportError & { status: number } {
  return error instanceof GitHubTransportError && !(error instanceof GitHubRateLimitError) && [403, 404, 405, 409, 410, 422, 451].includes(error.status ?? 0);
}

export class GitHubConflictError extends Error {
  constructor(operation: string) {
    super(`GitHub ${operation} returned conflicting remote state`);
    this.name = "GitHubConflictError";
  }
}

type RequestFailure = {
  status?: number;
  message?: string;
  response?: { headers?: Record<string, string | undefined> };
};

const requestTimeout = 20_000;
const gitTimeout = 120_000;
const requestOptions = {
  retry: { enabled: false },
  throttle: { enabled: false },
  request: { timeout: requestTimeout },
};
const exec = promisify(execFile);
const shaPattern = /^[0-9a-f]{40}$/;
/** `neon/issue-7` (POC flow) or `neon/lot-pilote/v1-us2` (a story of a lot); a later pull request adds `-2`. */
const workBranchPattern = /^neon\/(?:issue-[1-9][0-9]*|[a-z][a-z0-9-]{0,39}\/v[1-9][0-9]{0,5}-us[1-9][0-9]{0,3}(?:-[2-9])?)$/;
/** Where the stories of approved lots are merged; `main` only moves by a promotion. */
export const integrationBranch = "neon/integration";

export function repoPath(repo: Repo): { owner: string; repo: string } {
  if (
    !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(repo.owner) ||
    !/^[a-z0-9_.-]{1,100}$/i.test(repo.name) ||
    /^\.{1,2}$/.test(repo.name) ||
    !Number.isSafeInteger(repo.id) || repo.id < 1
  ) {
    throw new TypeError("Invalid repository identity");
  }
  return { owner: repo.owner, repo: repo.name };
}

export function checkIssue(issue: number): number {
  if (!Number.isSafeInteger(issue) || issue < 1) throw new TypeError("Invalid issue number");
  return issue;
}

export function checkBranch(branch: string): string {
  const valid = /^[a-z0-9][a-z0-9._/-]{0,249}$/i.test(branch) &&
    !branch.includes("..") &&
    branch.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
  if (!valid) throw new TypeError("Invalid branch");
  return branch;
}

export function checkLabel(label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._ -]{0,49}$/.test(label)) throw new TypeError("Invalid label");
  return label;
}

export function checkIssueDraft(draft: IssueDraft): string {
  if (!draft.labels.length || draft.labels.length > 10) throw new TypeError("An issue draft needs one to ten labels");
  draft.labels.forEach(checkLabel);
  if (!draft.title.trim() || draft.title.length > 256) throw new TypeError("Invalid issue title");
  const body = renderedBody(draft.body, draft.marker);
  if (body.length > 60_000) throw new TypeError("Issue body too long");
  return body;
}

export function checkWorkBranch(branch: string): string {
  if (!workBranchPattern.test(branch)) throw new TypeError("Invalid Neon branch");
  return branch;
}

export function checkRepositoryDraft({ name, description }: RepositoryDraft): void {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new TypeError("Invalid repository name");
  if (!description.trim() || description.length > 350 || /[\x00-\x1f\x7f]/.test(description)) throw new TypeError("Invalid repository description");
}

/** The branch the first commit of a repository Neon creates goes to; nothing else is ever pushed there. */
export const firstBranch = "main";

/**
 * The refspec and lease of an allowed push. A work branch must be absent, or still at the `expected` SHA Neon
 * published before. The integration branch only takes a fast-forward, which the remote enforces. `seed` is the first
 * commit of an empty repository.
 */
export function pushArguments(args: string[], url: string): string[] | undefined {
  const [operation, candidate, branch, expected] = args;
  if (operation === "seed" && args.length === 2 && candidate !== undefined && shaPattern.test(candidate)) {
    const ref = `refs/heads/${firstBranch}`;
    return ["push", "--no-recurse-submodules", `--force-with-lease=${ref}:`, "--", url, `${candidate}:${ref}`];
  }
  if (operation !== "push" || candidate === undefined || !shaPattern.test(candidate) || branch === undefined || args.length > 4) return undefined;
  if (expected !== undefined && !shaPattern.test(expected)) return undefined;
  if (branch === integrationBranch) {
    return expected === undefined ? ["push", "--no-recurse-submodules", "--", url, `${candidate}:refs/heads/${branch}`] : undefined;
  }
  const ref = `refs/heads/${checkWorkBranch(branch)}`;
  // An empty lease atomically requires an absent ref. It cannot replace an existing branch.
  return ["push", "--no-recurse-submodules", `--force-with-lease=${ref}:${expected ?? ""}`, "--", url, `${candidate}:${ref}`];
}

function issueNumberFromUrl(repo: Repo, url: string): number | undefined {
  const prefix = `https://api.github.com/repos/${repo.owner}/${repo.name}/issues/`;
  if (!url.toLowerCase().startsWith(prefix.toLowerCase())) return undefined;
  const suffix = url.slice(prefix.length);
  const number = Number(suffix);
  if (!/^[1-9][0-9]*$/.test(suffix) || !Number.isSafeInteger(number)) return undefined;
  return number;
}

type RawComment = {
  id: number | bigint;
  user: { id: number | bigint; type: string } | null;
  body?: string | null;
  created_at: string;
  updated_at: string;
  issue_url: string;
  html_url: string;
};

function numericId(value: number | bigint): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new GitHubConflictError("resource identity");
  return id;
}

type RawIssue = {
  number: number;
  state: string;
  title: string;
  body?: string | null;
  html_url: string;
  pull_request?: unknown;
  user: { id: number | bigint; type: string } | null;
  labels: (string | { name?: string })[];
};

function normalizeIssue(raw: RawIssue): ListedIssue {
  return {
    number: raw.number,
    state: raw.state === "open" ? "open" : "closed",
    title: raw.title,
    body: raw.body ?? "",
    isPullRequest: Boolean(raw.pull_request),
    url: raw.html_url,
    labels: raw.labels.map((label) => typeof label === "string" ? label : label.name ?? "").filter(Boolean),
    authorId: raw.user ? numericId(raw.user.id) : 0,
    authorType: raw.user?.type ?? "Unknown",
  };
}

function normalizeComment(raw: RawComment, issue: number): Comment {
  return {
    id: numericId(raw.id),
    authorId: raw.user ? numericId(raw.user.id) : 0,
    authorType: raw.user?.type ?? "Unknown",
    body: raw.body ?? "",
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    issueNumber: issue,
    url: raw.html_url,
  };
}

export function orderedComments(comments: Comment[]): Comment[] {
  return comments.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id - right.id);
}

export function markerPresent(body: string, marker: string): boolean {
  return body.split(/\r?\n/).some((line) => line === marker);
}

export function renderedBody(body: string, marker: string): string {
  if (!/^<!-- [a-zA-Z0-9:/._ -]{1,180} -->$/.test(marker) || marker.slice(5, -4).includes("--")) {
    throw new TypeError("Invalid publication marker");
  }
  return `${body.replaceAll("<!--", "&lt;!--").trimEnd()}\n\n${marker}`;
}

function rateLimitDelay(failure: RequestFailure, now: number): number | undefined {
  if (failure.status !== 403 && failure.status !== 429) return undefined;
  const headers = failure.response?.headers;
  const retryHeader = headers?.["retry-after"];
  const retryDelay = retryHeader === undefined ? NaN : Number(retryHeader);
  const reset = Number(headers?.["x-ratelimit-reset"]) * 1000;
  if (Number.isFinite(retryDelay) && retryDelay >= 0) return now + Math.max(1000, retryDelay * 1000);
  if (retryHeader !== undefined) {
    const retryDate = Date.parse(retryHeader);
    if (Number.isFinite(retryDate)) return Math.max(now + 1000, retryDate);
  }
  if (headers?.["x-ratelimit-remaining"] === "0") return Number.isFinite(reset) ? Math.max(now + 1000, reset) : now + 60_000;
  if (failure.status === 429 || /rate limit/i.test(failure.message ?? "")) return now + 60_000;
  return undefined;
}

export class Github implements GitHubPort {
  private readonly app: App;
  private readonly octokitOptions: typeof requestOptions;
  private readonly credentials = new Map<number, Credential>();
  private bot?: { id: number; login: string };
  private notBefore = 0;
  private backoff = 60_000;

  constructor(private readonly options: GitHubOptions, requestFetch?: typeof globalThis.fetch) {
    this.octokitOptions = {
      ...requestOptions,
      request: { ...requestOptions.request, ...(requestFetch === undefined ? {} : { fetch: requestFetch }) },
    };
    this.app = new App({
      appId: options.appId,
      privateKey: options.privateKey,
      Octokit: Octokit.defaults(this.octokitOptions),
    });
  }

  private async request<T>(operation: string, run: () => Promise<T>): Promise<T> {
    if (Date.now() < this.notBefore) throw new GitHubRateLimitError(operation, 429, this.notBefore);
    try {
      return await run();
    } catch (error) {
      if (error instanceof GitHubTransportError || error instanceof GitHubConflictError) throw error;
      const failure = (error && typeof error === "object" ? error : {}) as RequestFailure;
      const now = Date.now();
      const retryAt = rateLimitDelay(failure, now);
      if (retryAt !== undefined) {
        this.notBefore = Math.max(retryAt, now + this.backoff);
        this.backoff = Math.min(this.backoff * 2, 15 * 60_000);
        throw new GitHubRateLimitError(operation, failure.status ?? 429, this.notBefore);
      }
      throw new GitHubTransportError(operation, failure.status);
    }
  }

  private async credentialsFor(repo: Repo): Promise<Credential> {
    repoPath(repo);
    const cached = this.credentials.get(repo.id);
    if (cached && Date.now() < cached.expiresAt - 60_000) return cached;
    const { data } = await this.request("installation token", () =>
      this.app.octokit.rest.apps.createInstallationAccessToken({
        installation_id: this.options.installationId,
        repository_ids: [repo.id],
      }),
    );
    const expiresAt = Date.parse(data.expires_at);
    if (!data.token || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new GitHubTransportError("installation token");
    }
    const credential = { client: new Octokit({ ...this.octokitOptions, auth: data.token }), token: data.token, expiresAt };
    this.credentials.set(repo.id, credential);
    return credential;
  }

  private async client(repo: Repo): Promise<Octokit> {
    const credential = await this.credentialsFor(repo);
    return credential.client;
  }

  private async appBot(client: Octokit): Promise<{ id: number; login: string }> {
    if (this.bot !== undefined) return this.bot;
    const { data: app } = await this.request("app identity", () => this.app.octokit.rest.apps.getAuthenticated());
    if (!app || numericId(app.id) !== this.options.appId || typeof app.slug !== "string" || !app.slug) {
      throw new GitHubConflictError("app identity");
    }
    const login = `${app.slug}[bot]`;
    const { data: bot } = await this.request("bot identity", () => client.rest.users.getByUsername({ username: login }));
    if (bot.type !== "Bot") throw new GitHubConflictError("bot identity");
    this.bot = { id: numericId(bot.id), login };
    return this.bot;
  }

  async author(repo: Repo): Promise<GitAuthor> {
    const { id, login } = await this.appBot(await this.client(repo));
    return { name: login, email: `${id}+${login}@users.noreply.github.com` };
  }

  async listComments(repo: Repo, since: string): Promise<Comment[]> {
    const path = repoPath(repo);
    const client = await this.client(repo);
    const rows = await this.request("list repository comments", () =>
      client.paginate(client.rest.issues.listCommentsForRepo, {
        ...path,
        sort: "updated",
        direction: "asc",
        since,
        per_page: 100,
      }),
    );
    const comments: Comment[] = [];
    for (const raw of rows) {
      const issue = issueNumberFromUrl(repo, raw.issue_url);
      if (issue !== undefined) comments.push(normalizeComment(raw, issue));
    }
    this.backoff = 60_000;
    return orderedComments(comments);
  }

  async listIssueComments(repo: Repo, issue: number): Promise<Comment[]> {
    const client = await this.client(repo);
    const rows = await this.request("list issue comments", () =>
      client.paginate(client.rest.issues.listComments, { ...repoPath(repo), issue_number: checkIssue(issue), per_page: 100 }),
    );
    return orderedComments(rows.map((raw) => normalizeComment(raw, issue)));
  }

  async issue(repo: Repo, issue: number): Promise<Issue> {
    const client = await this.client(repo);
    const data = await this.request("read issue", () =>
      client.rest.issues.get({ ...repoPath(repo), issue_number: checkIssue(issue) }),
    ).then((response) => response.data, (error: unknown) => {
      if (error instanceof GitHubTransportError && error.status === 410) return undefined;
      throw error;
    });
    if (!data) return deletedIssue(repo, issue);
    return {
      number: data.number,
      state: data.state === "open" ? "open" : "closed",
      body: data.body ?? "",
      title: data.title,
      isPullRequest: Boolean(data.pull_request),
      url: data.html_url,
    };
  }

  async branchSha(repo: Repo, branch: string): Promise<string | null> {
    const client = await this.client(repo);
    try {
      const { data } = await this.request("read ref", () =>
        client.rest.git.getRef({ ...repoPath(repo), ref: `heads/${checkBranch(branch)}` }),
      );
      if (data.ref !== `refs/heads/${branch}` || data.object.type !== "commit" || !shaPattern.test(data.object.sha)) {
        throw new GitHubConflictError("read ref");
      }
      return data.object.sha;
    } catch (error) {
      // 409: the repository has no commit at all.
      if (error instanceof GitHubTransportError && (error.status === 404 || error.status === 409)) return null;
      throw error;
    }
  }

  async getOrPostComment(
    repo: Repo, issue: number, marker: string, body: string, allowPost: boolean, beforeWrite?: () => void,
  ): Promise<Comment | null> {
    const payload = renderedBody(body, marker);
    const client = await this.client(repo);
    const { id: botId } = await this.appBot(client);
    const comments = await this.listIssueComments(repo, issue);
    const matches = comments.filter((comment) =>
      comment.authorId === botId && comment.authorType === "Bot" && markerPresent(comment.body, marker),
    );
    if (matches.length > 1) throw new GitHubConflictError("reconcile comment");
    if (matches[0] !== undefined || !allowPost) return matches[0] ?? null;
    beforeWrite?.();
    const { data } = await this.request("create issue comment", () =>
      client.rest.issues.createComment({ ...repoPath(repo), issue_number: checkIssue(issue), body: payload }),
    );
    const result = normalizeComment(data, issue);
    if (result.authorId !== botId || result.authorType !== "Bot" || !markerPresent(result.body, marker)) {
      throw new GitHubConflictError("create issue comment");
    }
    return result;
  }

  async getOrOpenPull(repo: Repo, pull: PullDraft, allowPost: boolean, beforeWrite?: () => void): Promise<Pull | null> {
    const path = repoPath(repo);
    const head = checkWorkBranch(pull.head);
    const base = checkBranch(pull.base);
    if (head === base) throw new TypeError("Neon head and base must differ");
    const payload = renderedBody(pull.body, pull.marker);
    const client = await this.client(repo);
    const { id: botId } = await this.appBot(client);
    const rows = await this.request("list pull requests", () =>
      client.paginate(client.rest.pulls.list, { ...path, head: `${repo.owner}:${head}`, base, state: "all", per_page: 100 }),
    );
    const sameRefs = rows.filter((row) =>
      row.head.repo?.id === repo.id && row.head.ref === head && row.base.repo?.id === repo.id && row.base.ref === base,
    );
    const matches = sameRefs.filter((row) => row.user?.type === "Bot" && numericId(row.user.id) === botId && markerPresent(row.body ?? "", pull.marker));
    if (sameRefs.length !== matches.length || matches.length > 1) {
      throw new GitHubConflictError("reconcile pull request");
    }
    const existing = matches[0];
    if (existing || !allowPost) {
      return existing ? { number: existing.number, url: existing.html_url, headSha: existing.head.sha, state: existing.state } : null;
    }
    beforeWrite?.();
    const { data } = await this.request("create pull request", () =>
      client.rest.pulls.create({ ...path, head, base, title: pull.title, body: payload, draft: false }),
    );
    if (
      data.user?.type !== "Bot" || numericId(data.user.id) !== botId || data.head.repo?.id !== repo.id || data.base.repo?.id !== repo.id ||
      data.head.ref !== head || data.base.ref !== base || !markerPresent(data.body ?? "", pull.marker)
    ) throw new GitHubConflictError("create pull request");
    return { number: data.number, url: data.html_url, headSha: data.head.sha, state: data.state };
  }

  async listIssuesByLabel(repo: Repo, label: string): Promise<ListedIssue[]> {
    const client = await this.client(repo);
    const rows = await this.request("list issues by label", () =>
      client.paginate(client.rest.issues.listForRepo, { ...repoPath(repo), labels: checkLabel(label), state: "all", per_page: 100 }),
    );
    return rows.map((raw) => normalizeIssue(raw as RawIssue)).filter((issue) => !issue.isPullRequest)
      .sort((left, right) => left.number - right.number);
  }

  async getOrCreateIssue(repo: Repo, draft: IssueDraft, allowPost: boolean, beforeWrite?: () => void): Promise<ListedIssue | null> {
    const payload = checkIssueDraft(draft);
    const client = await this.client(repo);
    const { id: botId } = await this.appBot(client);
    const listed = await this.listIssuesByLabel(repo, draft.labels[0]!);
    const matches = listed.filter((issue) => issue.authorId === botId && issue.authorType === "Bot" && markerPresent(issue.body, draft.marker));
    if (matches.length > 1) throw new GitHubConflictError("reconcile issue");
    if (matches[0] !== undefined || !allowPost) return matches[0] ?? null;
    beforeWrite?.();
    const { data } = await this.request("create issue", () =>
      client.rest.issues.create({ ...repoPath(repo), title: draft.title, body: payload, labels: draft.labels }),
    );
    const created = normalizeIssue(data as RawIssue);
    if (created.authorId !== botId || created.authorType !== "Bot" || !markerPresent(created.body, draft.marker)) {
      throw new GitHubConflictError("create issue");
    }
    return created;
  }

  async updateIssue(repo: Repo, issue: number, patch: IssuePatch): Promise<ListedIssue> {
    patch.labels?.forEach(checkLabel);
    const client = await this.client(repo);
    const { data } = await this.request("update issue", () =>
      client.rest.issues.update({
        ...repoPath(repo), issue_number: checkIssue(issue),
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.body === undefined ? {} : { body: patch.body }),
        ...(patch.labels === undefined ? {} : { labels: patch.labels }),
        ...(patch.closed === undefined ? {} : { state: "closed" as const, state_reason: patch.closed }),
      }),
    );
    return normalizeIssue(data as RawIssue);
  }

  async labelReview(repo: Repo, issue: number): Promise<void> {
    const client = await this.client(repo);
    await this.request("add review label", () =>
      client.rest.issues.addLabels({ ...repoPath(repo), issue_number: checkIssue(issue), labels: ["neon:review"] }),
    );
  }

  async acknowledge(repo: Repo, comment: number): Promise<void> {
    const client = await this.client(repo);
    await this.request("acknowledge comment", () =>
      client.rest.reactions.createForIssueComment({ ...repoPath(repo), comment_id: comment, content: "eyes" }),
    );
  }

  async pull(repo: Repo, number: number): Promise<PullState> {
    const client = await this.client(repo);
    const { data } = await this.request("read pull request", () =>
      client.rest.pulls.get({ ...repoPath(repo), pull_number: checkIssue(number) }),
    );
    return {
      number: data.number, url: data.html_url, headSha: data.head.sha, state: data.state, merged: data.merged,
      // Before a merge this field names GitHub's test merge commit, which proves nothing.
      ...(data.merged && data.merge_commit_sha ? { mergeSha: data.merge_commit_sha } : {}),
    };
  }

  async mergePull(repo: Repo, merge: MergeRequest): Promise<void> {
    const client = await this.client(repo);
    await this.request("merge pull request", () =>
      client.rest.pulls.merge({
        ...repoPath(repo), pull_number: checkIssue(merge.number), sha: merge.headSha, merge_method: "squash",
        commit_title: merge.title, commit_message: merge.message,
      }),
    );
  }

  async ensureIntegration(repo: Repo, from: string): Promise<string> {
    const existing = await this.branchSha(repo, integrationBranch);
    if (existing) return existing;
    if (!shaPattern.test(from)) throw new TypeError("Invalid integration start");
    const client = await this.client(repo);
    await this.request("create integration branch", () =>
      client.rest.git.createRef({ ...repoPath(repo), ref: `refs/heads/${integrationBranch}`, sha: from }),
    );
    return from;
  }

  async contains(repo: Repo, head: string, commit: string): Promise<boolean> {
    if (!shaPattern.test(head) || !shaPattern.test(commit)) throw new TypeError("Invalid commit");
    const client = await this.client(repo);
    try {
      const { data } = await this.request("compare commits", () =>
        client.rest.repos.compareCommitsWithBasehead({ ...repoPath(repo), basehead: `${commit}...${head}`, per_page: 1 }),
      );
      return data.status === "ahead" || data.status === "identical";
    } catch (error) {
      if (error instanceof GitHubTransportError && error.status === 404) return false;
      throw error;
    }
  }

  async fastForward(repo: Repo, branch: string, commit: string): Promise<void> {
    if (!shaPattern.test(commit)) throw new TypeError("Invalid commit");
    const client = await this.client(repo);
    await this.request("fast-forward branch", () =>
      client.rest.git.updateRef({ ...repoPath(repo), ref: `heads/${checkBranch(branch)}`, sha: commit, force: false }),
    );
  }

  async listOpenedIssues(repo: Repo, since: string): Promise<OpenedIssue[]> {
    const client = await this.client(repo);
    const rows = await this.request("list opened issues", () =>
      client.paginate(client.rest.issues.listForRepo, { ...repoPath(repo), state: "open", since, sort: "created", direction: "asc", per_page: 100 }),
    );
    return rows.map((raw) => ({ ...normalizeIssue(raw as RawIssue), createdAt: raw.created_at })).filter((issue) => !issue.isPullRequest);
  }

  async getOrCreateRepository(
    beside: Repo, draft: RepositoryDraft, allowPost: boolean, beforeWrite?: () => void,
  ): Promise<Repo | "taken" | null> {
    checkRepositoryDraft(draft);
    const { owner } = repoPath(beside);
    const client = await this.creator();
    const read = (raw: { id: number | bigint; name: string; private: boolean; owner: { login: string } | null; description: string | null }): Repo | "taken" => {
      if (raw.name.toLowerCase() !== draft.name || raw.owner?.login.toLowerCase() !== owner.toLowerCase()) throw new GitHubConflictError("repository identity");
      return raw.private && raw.description === draft.description ? { owner: raw.owner.login, name: raw.name, id: numericId(raw.id) } : "taken";
    };
    try {
      const { data } = await this.request("read repository", () => client.rest.repos.get({ owner, repo: draft.name }));
      return read(data);
    } catch (error) {
      if (!(error instanceof GitHubTransportError) || error.status !== 404) throw error;
    }
    if (!allowPost) return null;
    beforeWrite?.();
    try {
      const { data } = await this.request("create repository", () => client.rest.repos.createForAuthenticatedUser({
        name: draft.name, description: draft.description, private: true, has_wiki: false, has_projects: false, auto_init: false,
      }));
      const created = read(data);
      if (created === "taken") throw new GitHubConflictError("create repository");
      return created;
    } catch (error) {
      // The App does not see every repository of the account: GitHub knows the name is taken.
      if (error instanceof GitHubTransportError && error.status === 422) return "taken";
      throw error;
    }
  }

  /** A client that may create repositories, and read what the App sees of the others: nothing more. */
  private async creator(): Promise<Octokit> {
    // The types of the pinned client are older than this permission, which GitHub documents for `POST /user/repos`.
    const permissions = { metadata: "read", repository_creation: "write" } as const;
    const { data } = await this.request("repository creation token", () =>
      this.app.octokit.rest.apps.createInstallationAccessToken({ installation_id: this.options.installationId, permissions }),
    );
    return new Octokit({ ...this.octokitOptions, auth: data.token });
  }

  async git(repo: Repo, args: string[], cwd: string): Promise<string> {
    const path = repoPath(repo);
    const [operation, first, second] = args;
    const url = `https://github.com/${path.owner}/${path.repo}.git`;
    const push = pushArguments(args, url);
    let command: string[];
    if (push) {
      command = push;
    } else if (args.length === 2 && operation === "fetch" && first !== undefined && shaPattern.test(first)) {
      command = ["fetch", "--no-tags", "--no-recurse-submodules", "--", url, first];
    } else if (args.length === 3 && operation === "fetch" && first === "--depth=1" && second !== undefined) {
      const ref = shaPattern.test(second) ? second : `refs/heads/${checkBranch(second)}`;
      command = ["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", url, ref];
    } else {
      throw new TypeError("Unsupported GitHub git operation");
    }
    const { token } = await this.credentialsFor(repo);
    const credentialDir = await mkdtemp(join(tmpdir(), "neon-git-"));
    const askpass = join(credentialDir, "askpass");
    try {
      await writeFile(askpass, [
        "#!/bin/sh",
        'case "$1" in',
        "  \"Username for 'https://github.com': \" ) printf '%s\\n' x-access-token ;;",
        "  \"Password for 'https://x-access-token@github.com': \" ) printf '%s\\n' \"$NEON_GIT_CREDENTIAL\" ;;",
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"), { mode: 0o700, flag: "wx" });
      const { stdout } = await exec("git", [
        "-c", "credential.helper=",
        "-c", "credential.useHttpPath=false",
        "-c", "core.hooksPath=/dev/null",
        "-c", "http.followRedirects=false",
        "-c", "http.sslVerify=true",
        "-c", "protocol.allow=never",
        "-c", "protocol.https.allow=always",
        ...command,
      ], {
        cwd,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: credentialDir,
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: askpass,
          NEON_GIT_CREDENTIAL: token,
        },
        maxBuffer: 1024 * 1024,
        timeout: gitTimeout,
      });
      return stdout;
    } catch {
      throw new GitHubTransportError(`git ${operation}`);
    } finally {
      await rm(credentialDir, { recursive: true, force: true });
    }
  }
}
