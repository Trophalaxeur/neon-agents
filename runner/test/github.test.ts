import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  Github, GitHubConflictError, GitHubRateLimitError, GitHubTransportError, integrationBranch, isRefusal, pushArguments,
} from "../src/github.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const repo = { owner: "Owner", name: "test-repo", id: 45 };
const ownerPath = "/repos/Owner/test-repo";
const createdAt = "2026-01-01T10:00:00Z";
const marker = "<!-- neon:run1:question1 -->";
const appAuthor = { id: 802, type: "Bot" };
const humanAuthor = { id: 801, type: "User" };
const candidateSha = "a".repeat(40);

const response = (data: unknown, init?: ResponseInit) => Response.json(data, init);

function rawComment(id: number, issue: number, user = humanAuthor, body = "/neon start") {
  return {
    id,
    user,
    body,
    created_at: createdAt,
    updated_at: createdAt,
    issue_url: `https://api.github.com${ownerPath}/issues/${issue}`,
    html_url: `https://github.com${ownerPath}/issues/${issue}#issuecomment-${id}`,
  };
}

function mockGithub(route: (request: Request, url: URL) => Promise<Response> | Response): Github {
  const mockFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.github.com");
    if (url.pathname === "/app/installations/80/access_tokens") {
      assert.equal(request.method, "POST");
      const asked = await request.json() as { permissions?: unknown };
      if (asked.permissions) {
        assert.deepEqual(asked, { permissions: { metadata: "read", repository_creation: "write" } }, "a token that creates can do nothing else");
        return response({ token: "fake-creation-token", expires_at: "2030-01-01T00:00:00Z" });
      }
      assert.deepEqual(asked, { repository_ids: [repo.id] });
      return response({ token: "fake-installation-token", expires_at: "2030-01-01T00:00:00Z" });
    }
    if (url.pathname === "/app") return response({ id: 79, slug: "neon-test" });
    const creates = url.pathname === "/user/repos" || url.pathname === "/repos/Owner/morpion";
    assert.equal(request.headers.get("authorization"), creates ? "token fake-creation-token" : "token fake-installation-token");
    if (decodeURI(url.pathname) === "/users/neon-test[bot]") return response(appAuthor);
    return route(request, url);
  };
  return new Github({ appId: 79, installationId: 80, privateKey }, mockFetch);
}

test("paginates issue comments by update and returns new commands in creation order", async () => {
  const pages: string[] = [];
  const github = mockGithub((request, url) => {
    assert.equal(request.method, "GET");
    assert.equal(url.pathname, `${ownerPath}/issues/comments`);
    assert.equal(url.searchParams.get("sort"), "updated");
    assert.equal(url.searchParams.get("direction"), "asc");
    assert.equal(url.searchParams.get("since"), createdAt);
    const page = url.searchParams.get("page") ?? "1";
    pages.push(page);
    if (page === "2") return response([rawComment(12, 9), rawComment(11, 9)]);
    const next = new URL(url);
    next.searchParams.set("page", "2");
    return response([rawComment(13, 14), { ...rawComment(10, 9), issue_url: "https://api.github.com/repos/other/test-repo/issues/9" }], {
      headers: { link: `<${next.href}>; rel="next"` },
    });
  });
  const result = await github.listComments(repo, createdAt);
  assert.deepEqual(pages, ["1", "2"]);
  assert.deepEqual(result.map((row) => [row.id, row.issueNumber]), [[11, 9], [12, 9], [13, 14]]);
});

test("reconciles an accepted comment after an ambiguous response without reposting", async () => {
  const comments = [rawComment(55, 9, humanAuthor, marker)];
  let posts = 0;
  const github = mockGithub(async (request, url) => {
    assert.equal(url.pathname, `${ownerPath}/issues/9/comments`);
    if (request.method === "GET") return response(comments);
    assert.equal(request.method, "POST");
    const payload = await request.json() as { body: string };
    assert.deepEqual(payload, { body: `Which wording? &lt;!-- foreign -->\n\n${marker}` });
    posts++;
    comments.push(rawComment(56, 9, appAuthor, payload.body));
    throw new TypeError("Socket closed after remote acknowledgement");
  });
  await assert.rejects(github.getOrPostComment(repo, 9, marker, "Which wording? <!-- foreign -->", true), GitHubTransportError);
  const reconciled = await github.getOrPostComment(repo, 9, marker, "Which wording?", false);
  assert.equal(reconciled?.id, 56);
  assert.equal(posts, 1);
});

test("queries all pull states and only adopts a matching bot, marker and repository", async () => {
  const pull = {
    head: "neon/issue-9",
    base: "main",
    title: "Proof",
    body: "Candidate checked",
    marker: "<!-- neon:run1:pr -->",
  };
  const entry = {
    user: appAuthor,
    number: 44,
    html_url: "https://github.com/Owner/test-repo/pull/44",
    head: { repo: { id: repo.id }, ref: pull.head, sha: candidateSha },
    base: { repo: { id: repo.id }, ref: pull.base },
    body: `Candidate checked\n\n${pull.marker}`,
    state: "closed",
  };
  let foreignOwner = false;
  const github = mockGithub((request, url) => {
    assert.equal(request.method, "GET");
    assert.equal(url.pathname, `${ownerPath}/pulls`);
    assert.equal(url.searchParams.get("head"), `Owner:${pull.head}`);
    assert.equal(url.searchParams.get("base"), pull.base);
    assert.equal(url.searchParams.get("state"), "all");
    return response([
      { ...entry, head: { ...entry.head, repo: { id: 876 } } },
      { ...entry, user: foreignOwner ? humanAuthor : appAuthor },
    ]);
  });
  assert.deepEqual(await github.getOrOpenPull(repo, pull, true), {
    number: entry.number, url: entry.html_url, headSha: candidateSha, state: "closed",
  });
  foreignOwner = true;
  await assert.rejects(github.getOrOpenPull(repo, pull, true), GitHubConflictError);
});

test("a deleted issue reads as a closed one, any other refusal is told from an outage", async () => {
  let status = 410;
  const github = mockGithub(() => response({ message: "No" }, { status }));
  const { state, body } = await github.issue(repo, 9);
  assert.deepEqual([state, body], ["closed", ""]);
  status = 404;
  await assert.rejects(github.issue(repo, 9), (error) => isRefusal(error));
  status = 503;
  await assert.rejects(github.issue(repo, 9), (error) => error instanceof GitHubTransportError && !isRefusal(error));
});

test("pauses requests when GitHub returns Retry-After", async () => {
  let calls = 0;
  const github = mockGithub(() => {
    calls++;
    return response({ message: "Too many requests" }, { status: 429, headers: { "retry-after": "120" } });
  });
  const minimum = Date.now() + 120_000;
  await assert.rejects(github.listComments(repo, createdAt), (error) =>
    error instanceof GitHubRateLimitError && error.retryAt >= minimum,
  );
  await assert.rejects(github.issue(repo, 9), GitHubRateLimitError);
  assert.equal(calls, 1);
});

test("rejects git commands that can write outside the Neon branch without fetching credentials", async () => {
  const github = mockGithub(() => { throw new Error("Unexpected request"); });
  await assert.rejects(github.git(repo, ["push", candidateSha, "main"], "/tmp"), TypeError);
  await assert.rejects(github.git(repo, ["push", candidateSha, "neon/issue-9", "--force"], "/tmp"), TypeError);
  await assert.rejects(github.git(repo, ["fetch", "https://unknown.example/repo"], "/tmp"), TypeError);
});

test("creates a lot issue once: a lost acknowledgement is found again by label, bot and marker", async () => {
  const issueMarker = "<!-- neon:lot:lot-pilote:story:US1 -->";
  const rawIssue = (number: number, user: typeof appAuthor, body: string, extra: Record<string, unknown> = {}) => ({
    number, user, body, title: "US1 · Reading statistics", state: "open", labels: [{ name: "neon:proposed" }],
    html_url: `https://github.com/Owner/test-repo/issues/${number}`, ...extra,
  });
  const issues = [
    rawIssue(40, humanAuthor, `Copied text\n\n${issueMarker}`),
    rawIssue(41, appAuthor, `A pull request\n\n${issueMarker}`, { pull_request: { url: "x" } }),
  ];
  let creates = 0;
  const github = mockGithub(async (request, url) => {
    assert.equal(url.pathname, `${ownerPath}/issues`);
    if (request.method === "GET") {
      assert.equal(url.searchParams.get("labels"), "neon:proposed");
      assert.equal(url.searchParams.get("state"), "all");
      return response(issues);
    }
    assert.equal(request.method, "POST");
    const payload = await request.json() as { title: string; body: string; labels: string[] };
    assert.deepEqual(payload.labels, ["neon:proposed", "story"]);
    creates++;
    issues.push(rawIssue(43, appAuthor, payload.body));
    throw new TypeError("Socket closed after remote acknowledgement");
  });
  const draft = { marker: issueMarker, title: "US1 · Reading statistics", body: "Criteria", labels: ["neon:proposed", "story"] };
  assert.equal(await github.getOrCreateIssue(repo, draft, false), null, "a human copy of the marker is not ours");
  await assert.rejects(github.getOrCreateIssue(repo, draft, true), GitHubTransportError);
  const adopted = await github.getOrCreateIssue(repo, draft, true);
  assert.equal(adopted?.number, 43);
  assert.deepEqual(adopted?.labels, ["neon:proposed"]);
  assert.equal(creates, 1);
  await assert.rejects(github.getOrCreateIssue(repo, { ...draft, labels: [] }, true), TypeError);
});

test("a push is a lease on a work branch, or a plain fast-forward of the integration branch", () => {
  const url = "https://github.com/Owner/test-repo.git";
  const previous = "b".repeat(40);
  const story = "neon/lot-pilote/v1-us2";
  assert.deepEqual(pushArguments(["push", candidateSha, story], url)?.slice(2),
    [`--force-with-lease=refs/heads/${story}:`, "--", url, `${candidateSha}:refs/heads/${story}`]);
  assert.equal(pushArguments(["push", candidateSha, story, previous], url)?.[2], `--force-with-lease=refs/heads/${story}:${previous}`);
  const integration = pushArguments(["push", candidateSha, integrationBranch], url);
  assert.deepEqual(integration, ["push", "--no-recurse-submodules", "--", url, `${candidateSha}:refs/heads/${integrationBranch}`]);
  assert.equal(pushArguments(["push", candidateSha, integrationBranch, previous], url), undefined, "never replaces the integration branch");
  assert.equal(pushArguments(["push", candidateSha, story, "HEAD"], url), undefined);
  for (const branch of ["main", "neon/other", "neon/lot-pilote/v0-us1", "neon/lot-pilote/v1-us1/x", "neon/integration-2"]) {
    assert.throws(() => pushArguments(["push", candidateSha, branch], url), TypeError, branch);
  }
});

test("a merge names the verified head and squashes; the test merge commit of an open pull is not a proof", async () => {
  const mergeSha = "d".repeat(40);
  let merged = false;
  const github = mockGithub(async (request, url) => {
    if (request.method === "PUT") {
      assert.equal(url.pathname, `${ownerPath}/pulls/44/merge`);
      assert.deepEqual(await request.json(), { sha: candidateSha, merge_method: "squash", commit_title: "US1: Statistics (#44)", commit_message: "Closes #9" });
      if (merged) return response({ message: "Pull Request is not mergeable" }, { status: 405 });
      merged = true;
      return response({ merged: true, sha: mergeSha, message: "ok" });
    }
    assert.equal(url.pathname, `${ownerPath}/pulls/44`);
    return response({
      number: 44, html_url: "https://github.com/Owner/test-repo/pull/44", head: { sha: candidateSha }, state: merged ? "closed" : "open",
      merged, merge_commit_sha: mergeSha,
    });
  });
  const merge = { number: 44, headSha: candidateSha, title: "US1: Statistics (#44)", message: "Closes #9" };
  const open = await github.pull(repo, 44);
  assert.equal(open.merged, false);
  assert.equal(open.mergeSha, undefined);
  await github.mergePull(repo, merge);
  assert.deepEqual(await github.pull(repo, 44), {
    number: 44, url: "https://github.com/Owner/test-repo/pull/44", headSha: candidateSha, state: "closed", merged: true, mergeSha,
  });
  await assert.rejects(github.mergePull(repo, merge), (error) => error instanceof GitHubTransportError && error.status === 405);
});

test("the integration branch is created once, where it was asked", async () => {
  let head: string | undefined;
  let creates = 0;
  const github = mockGithub(async (request, url) => {
    if (request.method === "GET") {
      assert.equal(decodeURIComponent(url.pathname), `${ownerPath}/git/ref/heads/${integrationBranch}`);
      return head ? response({ ref: `refs/heads/${integrationBranch}`, object: { type: "commit", sha: head } }) : response({ message: "Not Found" }, { status: 404 });
    }
    assert.equal(url.pathname, `${ownerPath}/git/refs`);
    const payload = await request.json() as { ref: string; sha: string };
    assert.equal(payload.ref, `refs/heads/${integrationBranch}`);
    head = payload.sha;
    creates++;
    return response({ ref: payload.ref, object: { type: "commit", sha: head } }, { status: 201 });
  });
  assert.equal(await github.ensureIntegration(repo, candidateSha), candidateSha);
  assert.equal(await github.ensureIntegration(repo, "e".repeat(40)), candidateSha);
  assert.equal(creates, 1);
});

test("an ancestor is told by the comparison, and an unknown commit is not one", async () => {
  const head = "d".repeat(40);
  const statuses: Record<string, string> = { ["a".repeat(40)]: "ahead", [head]: "identical", ["b".repeat(40)]: "behind", ["c".repeat(40)]: "diverged" };
  const github = mockGithub((request, url) => {
    assert.equal(request.method, "GET");
    const [commit = "", compared] = decodeURIComponent(url.pathname).replace(`${ownerPath}/compare/`, "").split("...");
    assert.equal(compared, head);
    return statuses[commit] ? response({ status: statuses[commit] }) : response({ message: "Not Found" }, { status: 404 });
  });
  const contained = await Promise.all(["a", "d", "b", "c", "e"].map((letter) => github.contains(repo, head, letter.repeat(40))));
  assert.deepEqual(contained, [true, true, false, false, false]);
  await assert.rejects(github.contains(repo, "main", head), TypeError);
});

test("a promotion never forces the branch", async () => {
  let refuse = false;
  const github = mockGithub(async (request, url) => {
    assert.equal(request.method, "PATCH");
    assert.equal(decodeURIComponent(url.pathname), `${ownerPath}/git/refs/heads/main`);
    assert.deepEqual(await request.json(), { sha: candidateSha, force: false });
    return refuse ? response({ message: "Update is not a fast forward" }, { status: 422 }) : response({ ref: "refs/heads/main", object: { type: "commit", sha: candidateSha } });
  });
  await github.fastForward(repo, "main", candidateSha);
  refuse = true;
  await assert.rejects(github.fastForward(repo, "main", candidateSha), (error) => error instanceof GitHubTransportError && error.status === 422);
  await assert.rejects(github.fastForward(repo, "main", "HEAD"), TypeError);
});

test("commits belong to the App's own bot account, and a receipt is a reaction on the comment", async () => {
  const github = mockGithub(async (request, url) => {
    assert.equal(request.method, "POST");
    assert.equal(url.pathname, `${ownerPath}/issues/comments/7/reactions`);
    assert.deepEqual(await request.json(), { content: "eyes" });
    return response({ id: 1, content: "eyes" });
  });
  await github.acknowledge(repo, 7);
  assert.deepEqual(await github.author(repo), {
    name: "neon-test[bot]", email: `${appAuthor.id}+neon-test[bot]@users.noreply.github.com`,
  });
});

test("creates a private repository once: a lost answer finds it again by its description", async () => {
  const draft = { name: "morpion", description: "Morpion. Created by Neon for desk #4." };
  const rawRepository = (extra: Record<string, unknown> = {}) =>
    ({ id: 77, name: draft.name, private: true, owner: { login: repo.owner }, description: draft.description, ...extra });
  let existing: ReturnType<typeof rawRepository> | undefined;
  let creates = 0;
  let answer: () => Response = () => { throw new TypeError("Socket closed after remote acknowledgement"); };
  const github = mockGithub(async (request, url) => {
    if (request.method === "GET") {
      assert.equal(url.pathname, "/repos/Owner/morpion");
      return existing ? response(existing) : response({ message: "Not Found" }, { status: 404 });
    }
    assert.equal(`${request.method} ${url.pathname}`, "POST /user/repos");
    assert.deepEqual(await request.json(), { ...draft, private: true, has_wiki: false, has_projects: false, auto_init: false });
    creates++;
    return answer();
  });
  assert.equal(await github.getOrCreateRepository(repo, draft, false), null);
  assert.equal(creates, 0);
  await assert.rejects(github.getOrCreateRepository(repo, draft, true, () => { existing = rawRepository(); }), GitHubTransportError);
  assert.deepEqual(await github.getOrCreateRepository(repo, draft, true), { owner: "Owner", name: "morpion", id: 77 });
  assert.equal(creates, 1);

  for (const other of [{ description: "Something else" }, { private: false }]) {
    existing = rawRepository(other);
    assert.equal(await github.getOrCreateRepository(repo, draft, true), "taken");
  }
  existing = undefined;
  answer = () => response({ message: "Repository creation failed." }, { status: 422 });
  assert.equal(await github.getOrCreateRepository(repo, draft, true), "taken", "a repository the App does not see has the name");
  answer = () => response({ message: "Resource not accessible by integration" }, { status: 403 });
  await assert.rejects(github.getOrCreateRepository(repo, draft, true), (error) => error instanceof GitHubTransportError && error.status === 403);
  answer = () => response(rawRepository({ private: false }), { status: 201 });
  await assert.rejects(github.getOrCreateRepository(repo, draft, true), GitHubConflictError, "never goes on with a public repository");
  for (const invalid of [{ ...draft, name: "../x" }, { ...draft, name: "Morpion" }, { ...draft, description: "two\nlines" }]) {
    await assert.rejects(github.getOrCreateRepository(repo, invalid, true), TypeError);
  }
});

test("reads the issues opened at the desk with their date, without the pull requests", async () => {
  const raw = (number: number, extra: Record<string, unknown> = {}) => ({
    number, user: humanAuthor, body: null, title: "A game", state: "open", labels: [], created_at: createdAt,
    html_url: `https://github.com/Owner/test-repo/issues/${number}`, ...extra,
  });
  const github = mockGithub((_request, url) => {
    assert.equal(url.pathname, `${ownerPath}/issues`);
    assert.equal(url.searchParams.get("state"), "open");
    assert.equal(url.searchParams.get("since"), createdAt);
    return response([raw(4), raw(5, { pull_request: { url: "x" } })]);
  });
  const issues = await github.listOpenedIssues(repo, createdAt);
  assert.deepEqual(issues.map(({ number, body, authorId, createdAt: at }) => [number, body, authorId, at]), [[4, "", 801, createdAt]]);
});

test("an empty repository has no branch, and takes one first commit on main", async () => {
  const github = mockGithub(() => response({ message: "Git Repository is empty." }, { status: 409 }));
  assert.equal(await github.branchSha(repo, "main"), null);
  const url = "https://github.com/Owner/test-repo.git";
  assert.deepEqual(pushArguments(["seed", candidateSha], url),
    ["push", "--no-recurse-submodules", "--force-with-lease=refs/heads/main:", "--", url, `${candidateSha}:refs/heads/main`]);
  assert.equal(pushArguments(["seed", candidateSha, "main"], url), undefined);
  assert.equal(pushArguments(["seed", "HEAD"], url), undefined);
});
