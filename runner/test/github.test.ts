import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  Github, GitHubConflictError, GitHubRateLimitError, GitHubTransportError, integrationBranch, pushArguments,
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
      assert.deepEqual(await request.json(), { repository_ids: [repo.id] });
      return response({ token: "fake-installation-token", expires_at: "2030-01-01T00:00:00Z" });
    }
    if (url.pathname === "/app") return response({ id: 79, slug: "neon-test" });
    assert.equal(request.headers.get("authorization"), "token fake-installation-token");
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
