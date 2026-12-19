import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runProvider } from "../src/providers/index.js";
import { requestWorker, startWorker } from "../src/worker/index.js";
import type { WorkerConfig } from "../src/worker/index.js";
import { candidateChanges, ensureCheckout, trustedSpoolFile } from "../src/worker/workspace.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "neon-worker-test-"));
  const config: WorkerConfig = {
    socketPath: join(root, "worker.sock"),
    spoolDir: join(root, "spool"),
    workRoot: join(root, "worker"),
    codexHome: join(root, "codex"),
    claudeHome: join(root, "claude"),
    image: "localhost/neon-worker:test",
    attemptTimeoutMs: 10_000,
    verifyTimeoutMs: 5_000,
  };
  await mkdir(config.spoolDir, { mode: 0o750 });
  await Promise.all([config.workRoot, config.codexHome, config.claudeHome].map((dir) => mkdir(dir, { mode: 0o700 })));
  return { root, config };
}

function git(cwd: string, args: string[]) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Worker Test", "-c", "user.email=synthetic@example.test", ...args], { encoding: "utf8" }).trim();
}

test("a standalone checkout retains tracked and untracked changes between provider attempts", async (t) => {
  const { root, config } = await setup();
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "origin");
  await mkdir(join(source, "docs", "neon-poc"), { recursive: true });
  const doc = "docs/neon-poc/status.md";
  const handoff = "docs/neon-poc/handoff.md";
  await writeFile(join(source, doc), "Status: Pending\n");
  await writeFile(join(source, "remove.txt"), "Keep until test\n");
  git(source, ["init", "--initial-branch=main"]);
  git(source, ["add", "."]);
  git(source, ["commit", "-m", "Seed fixture"]);
  const baseSha = git(source, ["rev-parse", "HEAD"]);
  const run = join(config.spoolDir, "run-1");
  await mkdir(run, { mode: 0o750 });
  const bundle = join(run, "base.bundle");
  git(source, ["bundle", "create", bundle, "main"]);
  await chmod(bundle, 0o640);

  const checkout = await ensureCheckout(config, "run-1", baseSha);
  assert.equal(git(checkout, ["rev-parse", "HEAD"]), baseSha);
  assert.equal(git(checkout, ["remote"]), "");
  await writeFile(join(checkout, doc), "Status: Ready\n");
  await writeFile(join(checkout, handoff), "Partially complete\n");
  await rm(join(checkout, "remove.txt"));
  await symlink("/etc/passwd", join(checkout, "untrusted.md"));
  assert.equal(await ensureCheckout(config, "run-1", baseSha), checkout);
  assert.equal(await readFile(join(checkout, handoff), "utf8"), "Partially complete\n");
  const changes = await candidateChanges(config, "run-1");
  assert.deepEqual(changes.map((item) => [item.path, item.mode, item.content === null ? null : Buffer.from(item.content, "base64").toString("utf8")]), [
    [handoff, "100644", "Partially complete\n"],
    [doc, "100644", "Status: Ready\n"],
    ["remove.txt", "100644", null],
    ["untrusted.md", "120000", null],
  ]);
  await assert.rejects(ensureCheckout(config, "run-1", "f".repeat(40)), /base changed/);
});

test("worker rejects symbolic links and writable files in the controller spool", async (t) => {
  const { root, config } = await setup();
  t.after(() => rm(root, { force: true, recursive: true }));
  const run = join(config.spoolDir, "run-2");
  await mkdir(run, { mode: 0o750 });
  await symlink("/etc/passwd", join(run, "verify.sh"));
  await assert.rejects(trustedSpoolFile(config, "run-2", "verify.sh"), /Untrusted/);
  const archive = join(run, "candidate.tar");
  await writeFile(archive, "archive");
  await chmod(archive, 0o666);
  await assert.rejects(trustedSpoolFile(config, "run-2", "candidate.tar"), /Untrusted/);
});

test("the opt-in quota fixture exercises the real adapter and leaves both partial changes", async (t) => {
  const { root } = await setup();
  t.after(() => rm(root, { force: true, recursive: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  const source = await readFile(new URL("../../test/fixtures/codex-quota-app-server.cjs", import.meta.url), "utf8");
  await writeFile(join(bin, "codex"), source.replace(/^#![^\n]+/, `#!${process.execPath}`), { mode: 0o700 });
  const checkout = join(root, "checkout");
  const docs = join(checkout, "docs", "neon-poc");
  await mkdir(docs, { recursive: true });
  await writeFile(join(docs, "status.md"), "Status: Pending\n");
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? "/usr/bin:/bin"}`;
  try {
    const result = await runProvider({ provider: "codex", cwd: checkout, prompt: "Synthetic quota acceptance run" });
    assert.equal(result.outcome, "quota");
    assert.equal(result.sessionId, "fixture-thread");
    assert.ok(result.resetAt && result.resetAt > Date.now());
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  assert.equal(await readFile(join(docs, "status.md"), "utf8"), "Status: Ready\n");
  assert.match(await readFile(join(docs, "handoff.md"), "utf8"), /Partial change/);
});

test("socket protocol rejects a path or free command from the caller", async (t) => {
  const { root, config } = await setup();
  t.after(() => rm(root, { force: true, recursive: true }));
  await assert.rejects(requestWorker(config.socketPath, { op: "status", runId: "../../etc", attemptId: "attempt-1" }), /Invalid string/);
  const server = await startWorker(config).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    t.skip("Execution sandbox disallows Unix socket binding");
    return undefined;
  });
  if (!server) return;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const response = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(config.socketPath);
    let result = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write('{"op":"start","command":"invalid"}\n'));
    socket.on("data", (chunk: string) => { result += chunk; });
    socket.on("end", () => resolve(result));
    socket.on("error", reject);
  });
  assert.deepEqual(JSON.parse(response), { ok: false, error: "Unsupported worker request" });
});
