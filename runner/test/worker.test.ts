import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runProvider } from "../src/providers/index.js";
import { requestWorker, startWorker } from "../src/worker/index.js";
import type { WorkerConfig } from "../src/worker/index.js";
import { workerEnvironment } from "../src/worker/exec.js";
import { maxSentPicture, requestSchema, responseSchema } from "../src/worker/protocol.js";
import { WorkerRunner } from "../src/worker/runner.js";
import { maxReportFile } from "../src/test-report.js";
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
  // What a test run left behind is named, so that dev knows what to delete.
  await mkdir(join(checkout, "test/tmp-x"), { recursive: true });
  await Promise.all(Array.from({ length: 126 }, (_, index) => writeFile(join(checkout, "test/tmp-x", index + ".json"), "{}")));
  await assert.rejects(candidateChanges(config, "run-1"), /most of them in test\/tmp-x: delete what is no part of the story/);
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

/** Stands in for podman: logs its arguments, keeps one container per name, and "runs" it for an instant. */
const fakePodman = `
const { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const root = process.env.HOME + "/podman/";
const [, command, ...args] = process.argv.slice(2);
mkdirSync(root, { recursive: true });
appendFileSync(process.env.HOME + "/podman.log", JSON.stringify([command, ...args]) + "\\n");
const name = args.at(-1);
switch (command) {
  case "container": process.exit(existsSync(root + name) ? 0 : 1);
  case "create": writeFileSync(root + args[args.indexOf("--name") + 1], JSON.stringify(args)); break;
  case "start": {
    const out = JSON.parse(readFileSync(root + name, "utf8")).find((argument) => argument.endsWith(":/out:rw"))?.slice(0, -":/out:rw".length);
    // The browser leaves its report and one picture.
    if (out) {
      const report = process.env.HOME + "/tests.xml";
      if (existsSync(process.env.HOME + "/link-report")) symlinkSync(report, out + "/tests.xml");
      else if (existsSync(report)) writeFileSync(out + "/tests.xml", readFileSync(report));
      const shots = [{ file: "1.png", about: "the end of the visit" }];
      writeFileSync(out + "/report.json", JSON.stringify({ started: true, log: "", visits: [{ name: "Open", steps: [], errors: [], text: "Shelf", shots }] }));
      if (existsSync(process.env.HOME + "/link-picture")) symlinkSync("/etc/passwd", out + "/1.png");
      else writeFileSync(out + "/1.png", existsSync(process.env.HOME + "/big-picture") ? Buffer.alloc(1024 * 1024 + 1) : "picture");
    }
    break;
  }
  case "ps": {
    const labels = args.filter((_, index) => args[index - 1] === "--filter").map((filter) => filter.slice("label=".length));
    console.log(readdirSync(root).filter((file) => labels.every((label) => JSON.parse(readFileSync(root + file, "utf8")).includes(label))).join("\\n"));
    break;
  }
  case "inspect": console.log(readFileSync(root + name, "utf8").includes("neon-play") ? "exited 0" : "exited 3"); break;
  case "logs": console.log("not ok 1 - expected 3, got 2"); break;
  case "rm": rmSync(root + name); break;
  default: process.exit(125);
}
`;

/** A worker whose podman is the stand-in, with a candidate staged for one run. */
async function withFakePodman(t: TestContext, runId: string, more: Partial<WorkerConfig> = {}) {
  const { root, config } = await setup();
  const { HOME, PATH } = workerEnvironment;
  t.after(() => {
    Object.assign(workerEnvironment, { HOME, PATH });
    return rm(root, { force: true, recursive: true });
  });
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "podman"), `#!${process.execPath}\n${fakePodman}`, { mode: 0o700 });
  Object.assign(workerEnvironment, { HOME: root, PATH: `${bin}:${PATH}` });
  const spool = join(config.spoolDir, runId);
  await mkdir(spool, { mode: 0o750 });
  await writeFile(join(spool, "candidate.tar"), "archive");
  await chmod(join(spool, "candidate.tar"), 0o640);
  const calls = async () => (await readFile(join(root, "podman.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return { root, config, runner: new WorkerRunner({ ...config, ...more }), calls };
}

test("a check runs its command offline on the staged candidate and returns the end of its output", async (t) => {
  const { config, runner, calls } = await withFakePodman(t, "run-3");
  const check = { op: "checkStart", runId: "run-3", attemptId: "check-1", sha: "a".repeat(40), command: "node --test && echo \"$HOME\"" } as const;
  assert.deepEqual(await runner.handle(check), { ok: true, state: "running" });
  // The check of one run neither blocks nor counts as the dev container of another.
  await assert.rejects(runner.handle({ op: "candidate", runId: "run-4", attemptId: "dev-1" }), /no candidate result/);
  assert.deepEqual(await runner.handle({ op: "status", runId: "run-3", attemptId: "check-1" }), {
    ok: true, state: "finished",
    result: { outcome: "check", sha: check.sha, passed: false, exitCode: 3, log: "not ok 1 - expected 3, got 2\n" },
  });

  // Finished: a second request returns the stored result instead of running the check again.
  assert.equal((await runner.handle(check) as { state?: string }).state, "finished");
  const creates = (await calls()).filter(([command]) => command === "create");
  assert.equal(creates.length, 1);
  const create = creates[0]!;
  assert.equal(create[create.indexOf("--network") + 1], "none");
  assert.ok(create.includes("io.neon.run=run-3") && create.includes("io.neon.kind=check"));
  assert.ok(!create.some((argument) => argument.includes(config.codexHome) || argument.includes(":/auth")), "no provider session in a check");
  assert.equal(create.at(-1), check.command, "the command stays one argument");
});

test("a check asked for the report of its tests gets a place to write it, and only a plain file of a bounded size is read", async (t) => {
  const { root, runner, calls } = await withFakePodman(t, "run-7");
  const check = { op: "checkStart", runId: "run-7", sha: "a".repeat(40), command: 'node --test --test-reporter=junit --test-reporter-destination="$NEON_REPORT"' } as const;
  const testsOf = async (attemptId: string, report?: true) => {
    await runner.handle({ ...check, attemptId, ...(report ? { report } : {}) });
    const { result } = await runner.handle({ op: "status", runId: check.runId, attemptId }) as { result: { outcome: string; tests?: unknown } };
    assert.equal(result.outcome, "check");
    return result.tests;
  };
  assert.equal(await testsOf("check-1", true), undefined, "no report");
  await writeFile(join(root, "tests.xml"), '<testsuites><testcase name="adds" file="/tmp/candidate/test/a.test.js"/></testsuites>');
  assert.equal(await testsOf("check-2"), undefined, "not asked for");
  assert.deepEqual(await testsOf("check-3", true), [{ name: "adds", file: "test/a.test.js" }]);
  const [, plain, reporting] = (await calls()).filter(([command]) => command === "create");
  assert.ok(reporting!.includes("NEON_REPORT=/out/tests.xml") && reporting!.some((argument) => argument.endsWith(":/out:rw")));
  assert.ok(!plain!.some((argument) => argument.includes("NEON_REPORT=") || argument.endsWith(":/out:rw")));
  await writeFile(join(root, "link-report"), "");
  assert.equal(await testsOf("check-4", true), undefined, "a link");
  await rm(join(root, "link-report"));
  await writeFile(join(root, "tests.xml"), '<testcase name="adds"/>' + " ".repeat(maxReportFile));
  assert.equal(await testsOf("check-5", true), undefined, "too long");
});

test("an agent that searches the web gets its questions and nothing of the run", async (t) => {
  const { config, runner, calls } = await withFakePodman(t, "run-6");
  const start = { op: "start", runId: "run-6", attemptId: "research-1", baseSha: "a".repeat(40), provider: "codex", prompt: "Look it up.", output: "research@1", search: "live" } as const;
  await runner.handle(start);
  const create = (await calls()).find(([command]) => command === "create")!;
  assert.ok(create.some((argument) => argument.startsWith("/workspace:rw") && create[create.indexOf(argument) - 1] === "--tmpfs"));
  assert.ok(!create.some((argument) => argument.includes(config.workRoot) && argument.includes(":/workspace")), "no checkout");
  const request = create.find((argument) => argument.endsWith(":/run/neon-request.json:ro"))!.split(":")[0]!;
  assert.equal((JSON.parse(await readFile(request, "utf8")) as { search?: string }).search, "live");
  for (const more of [{ provider: "claude" as const }, { output: undefined }, { sources: ["journal"] }, { pictures: "play-1" }, { packages: "b".repeat(64) }]) {
    assert.equal(requestSchema.safeParse({ ...start, attemptId: "research-2", ...more }).success, false, JSON.stringify(more));
  }
  assert.ok(requestSchema.safeParse(start).success);
});

test("the browser uses the staged candidate offline, and its pictures go to the agent that judges them", async (t) => {
  const { root, config, runner, calls } = await withFakePodman(t, "run-5", { browserImage: "localhost/neon-browser:test" });
  const play = {
    op: "playStart", runId: "run-5", attemptId: "play-1", sha: "a".repeat(40), app: { start: "node src/server.ts", port: 3000, data: "data/" },
    visits: [{ name: "Open", steps: [{ action: "open", target: "/", value: "" }] }],
  } as const;
  await runner.handle({ ...play, app: { ...play.app }, visits: play.visits.map((visit) => ({ ...visit, steps: [...visit.steps] })) });
  const played = await runner.handle({ op: "status", runId: "run-5", attemptId: "play-1" });
  assert.ok("state" in played && played.state === "finished" && played.result.outcome === "play" && played.result.report.visits[0]?.shots[0]?.file === "1.png");
  const create = (await calls()).find(([command]) => command === "create")!;
  assert.equal(create[create.indexOf("--network") + 1], "none");
  assert.ok(create.includes("localhost/neon-browser:test") && create.at(-1) === "data/");
  assert.ok(!create.some((argument) => argument.includes(config.codexHome) || argument.includes(":/workspace")), "neither a provider session nor the checkout");

  await assert.rejects(runner.handle({ op: "start", runId: "run-5", attemptId: "look-1", baseSha: play.sha, provider: "codex", prompt: "Look", output: "look@1", pictures: "play-2" }));
  // The worker of an older configuration says no instead of trying.
  await assert.rejects(new WorkerRunner(config).handle({ ...play, attemptId: "play-3", app: { ...play.app }, visits: [] }), /no browser image/);

  // The report of the request asks for that picture, and for nothing else.
  assert.deepEqual(await runner.handle({ op: "picture", runId: "run-5", attemptId: "play-1", file: "1.png" }), { ok: true, picture: Buffer.from("picture").toString("base64") });
  await assert.rejects(runner.handle({ op: "picture", runId: "run-5", attemptId: "play-1", file: "2.png" }), /no such picture/);
  await assert.rejects(runner.handle({ op: "picture", runId: "run-5", attemptId: "play-9", file: "1.png" }), /no pictures/);
  assert.equal(requestSchema.safeParse({ op: "picture", runId: "run-5", attemptId: "play-1", file: "../report.json" }).success, false);
  assert.equal(responseSchema.safeParse({ ok: true, picture: Buffer.alloc(maxSentPicture).toString("base64") }).success, true);
  await writeFile(join(root, "big-picture"), "");
  await runner.handle({ ...play, attemptId: "play-5", app: { ...play.app }, visits: [] });
  await runner.handle({ op: "status", runId: "run-5", attemptId: "play-5" });
  await assert.rejects(runner.handle({ op: "picture", runId: "run-5", attemptId: "play-5", file: "1.png" }), /too large/);

  // A picture that is a link to something else is not a picture.
  await writeFile(join(root, "link-picture"), "");
  await runner.handle({ ...play, attemptId: "play-4", app: { ...play.app }, visits: [] });
  const linked = await runner.handle({ op: "status", runId: "run-5", attemptId: "play-4" });
  assert.ok("state" in linked && linked.state === "finished" && linked.result.outcome === "interrupted");
});
