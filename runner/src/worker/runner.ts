import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { playReport } from "../look.js";
import type { PlayRequest } from "../look.js";
import { scratch } from "../providers/codex.js";
import { keyOf, lockFile, manifestFile, namesPackages } from "../packages.js";
import { maxReportFile, readReport, type ReportedTest } from "../test-report.js";
import { execute, workerEnvironment } from "./exec.js";
import { checkedPodman, exists, podman, removeContainer, sourceVolumes } from "./podman.js";
import {
  maxCheckLog, maxSentPicture, outputId, providerResultSchema, resultSchema, sha, workerConfigSchema,
} from "./protocol.js";
import type { ResolvedWorkerConfig, Result, WorkerConfig, WorkerRequest, WorkerResponse } from "./protocol.js";
import { atomicJSON, baseFile, candidateChanges, ensureCheckout, isMissing, pathsFor, readFileWithoutSymlink, trustedSpoolFile } from "./workspace.js";

type Attempt = { runId: string; attemptId: string };
type StartRequest = Extract<WorkerRequest, { op: "start" | "verifyStart" | "checkStart" | "playStart" | "installStart" }>;
type InstallRequest = Extract<WorkerRequest, { op: "installStart" }>;
const managedLabel = "io.neon-poc.owner=v1";
type Kind = "write" | "read" | "check";
const kindLabel = (kind: Kind) => `io.neon.kind=${kind}`;
const runLabel = (runId: string) => `io.neon.run=${runId}`;
const maxReadResult = 1024 * 1024;
const maxPicture = 10 * 1024 * 1024;
/** A few visits in a browser take longer than a check; the player stops by itself before its container. */
const playTimeoutMs = 180_000;
const installTimeoutMs = 180_000;
const playerPath = fileURLToPath(new URL("player.js", import.meta.url));
const installerPath = fileURLToPath(new URL("install.js", import.meta.url));
const maxLock = 8 * 1024 * 1024;
/** Sets of installed packages kept for the next containers that need them, the last used ones. */
const maxInstalled = 12;
const containerPattern = /^neon-poc-[a-f0-9]{32}$/;
const missing = { ok: true, state: "missing" } as const;

const metadataSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("provider"), provider: z.enum(["codex", "claude"]), output: outputId.optional() }),
  z.strictObject({ kind: z.literal("verify"), sha }),
  z.strictObject({ kind: z.literal("check"), sha }),
  z.strictObject({ kind: z.literal("play"), sha }),
  /** `checkout`: the lock file goes back there. */
  z.strictObject({ kind: z.literal("install"), checkout: z.boolean() }),
]);

function containerName(attempt: Attempt) {
  const name = createHash("sha256").update(attempt.runId + "\0" + attempt.attemptId).digest("hex").slice(0, 32);
  return `neon-poc-${name}`;
}

async function isThere(path: string): Promise<boolean> {
  return stat(path).then(() => true, (error: unknown) => {
    if (!isMissing(error)) throw error;
    return false;
  });
}

/** Managed containers, of one kind and one run when given (podman ANDs label filters). */
async function liveNames(kind?: Kind, runId?: string): Promise<string[]> {
  const labels = [managedLabel, ...(kind ? [kindLabel(kind)] : []), ...(runId ? [runLabel(runId)] : [])];
  const filters = labels.flatMap((label) => ["--filter", `label=${label}`]);
  const names = await checkedPodman(["ps", "--all", ...filters, "--format", "{{.Names}}"], "list managed containers");
  if (!names) return [];
  const values = names.split("\n");
  if (!values.every((name) => containerPattern.test(name))) throw new Error("Unexpected managed container name");
  return values;
}

function sharedArgs(name: string, runId: string, timeoutMs: number, kind: Kind, network: boolean): string[] {
  const verification = kind === "check";
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined) throw new Error("Neon worker requires an unprivileged Linux identity");
  return [
    "create", "--name", name, "--label", managedLabel, "--label", kindLabel(kind), "--label", runLabel(runId), "--pull=never",
    // The tests of a project leave processes behind them, such as the maintenance Git starts: without a parent that ends them,
    // they use up the processes of the container and everything waits.
    "--init", "--userns=keep-id", "--user", `${uid}:${gid}`, "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    // Threads count, and every Node program has a dozen of them.
    "--pids-limit=512", "--cpus=2", verification ? "--memory=1536m" : "--memory=2g",
    "--timeout", String(Math.ceil(timeoutMs / 1000)), "--stop-timeout=2",
    "--log-driver=k8s-file", "--log-opt=max-size=1mb",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=320m,mode=1777", "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp",
    "--network", network ? "slirp4netns:allow_host_loopback=false" : "none",
  ];
}

const candidateRoot = "/tmp/candidate";

/** The packages sit where the code looks for them, on a mount of their own: the candidate is unpacked around it. */
function candidatePackages(installed: string, mode: "O" | "ro"): string[] {
  return ["--tmpfs", `${candidateRoot}:rw,nosuid,nodev,size=320m,mode=0700,U`, "--volume", `${installed}:${candidateRoot}/node_modules:${mode}`];
}

const unpackCandidate = [
  "umask 077",
  `mkdir -p ${candidateRoot}`,
  `tar --extract --file /run/neon-candidate.tar --directory ${candidateRoot} --no-same-owner --no-same-permissions`,
  `cd ${candidateRoot}`,
];
const verifier = [...unpackCandidate, "exec /bin/bash /run/neon-verify.sh"].join(" && ");
// The command is an argument, not part of this script; both streams go to stdout so the log keeps their order.
const checker = [...unpackCandidate, 'exec /bin/bash -o pipefail -c "$1" 2>&1'].join(" && ");
// The application writes where the contract says and nowhere else, as it will once it is online.
const player = [
  ...unpackCandidate, 'if [ -n "$1" ]; then mkdir -p "$1"; fi', "find . -path ./node_modules -prune -o -exec chmod a-w {} +", 'if [ -n "$1" ]; then chmod -R u+w "$1"; fi',
  `exec /usr/local/bin/node /opt/look/player.js /run/neon-play.json ${candidateRoot} /out`,
].join(" && ");

export class WorkerRunner {
  readonly #config: ResolvedWorkerConfig;

  constructor(config: WorkerConfig) {
    this.#config = workerConfigSchema.parse(config);
  }

  #attemptPaths(attempt: Attempt) {
    const { root } = pathsFor(this.#config, attempt.runId);
    const dir = join(root, containerName(attempt));
    return {
      dir, metadata: join(dir, "attempt.json"), result: join(dir, "result.json"), request: join(dir, "request.json"),
      archive: join(dir, "candidate.tar"), script: join(dir, "verify.sh"),
      out: join(dir, "out"), readResult: join(dir, "out", "result.json"),
      wanted: join(dir, "wanted"),
      checkReport: join(dir, "out", "tests.xml"),
      play: join(dir, "play.json"), playReport: join(dir, "out", "report.json"), pictures: join(dir, "pictures"),
    };
  }

  async #clearInputs(key: Attempt): Promise<void> {
    const { request, archive, script, out, play, wanted } = this.#attemptPaths(key);
    await Promise.all([request, archive, script, out, play, wanted].map((path) => rm(path, { force: true, recursive: true })));
  }

  /** The result a read-only role wrote to its `/out` mount: a bounded regular file. */
  async #readResult(path: string): Promise<Result> {
    const info = await lstat(path);
    if (!info.isFile() || info.size > maxReadResult) throw new Error("Unexpected read-only result file");
    return providerResultSchema.parse(JSON.parse(await readFile(path, "utf8")));
  }

  /** The tests a check says it ran, once its report is a bounded regular file. */
  async #reportedTests(path: string): Promise<ReportedTest[] | undefined> {
    const info = await lstat(path).catch(() => undefined);
    return info?.isFile() && info.nlink === 1 && info.size <= maxReportFile ? readReport(await readFile(path, "utf8"), candidateRoot) : undefined;
  }

  #installedDir(key: string): string {
    return join(this.#config.workRoot, "packages", key);
  }

  /** `node_modules/` of a finished installation. */
  async #installed(key: string): Promise<string> {
    const dir = this.#installedDir(key);
    const now = new Date();
    await utimes(dir, now, now);
    return join(dir, "node_modules");
  }

  /** The files npm starts from, and whether the lock file is already the one of that manifest. */
  async #wanted({ runId, sha }: InstallRequest): Promise<{ manifest?: string; lock?: string; settled: boolean }> {
    if (sha) {
      const archive = await trustedSpoolFile(this.#config, runId, "candidate.tar");
      const read = async (path: string) => {
        const { code, stdout } = await execute("tar", ["--extract", "--to-stdout", "--file", archive, path], workerEnvironment, 30_000, maxLock);
        return code === 0 ? stdout : undefined;
      };
      return { manifest: await read(manifestFile), lock: await read(lockFile), settled: true };
    }
    const left = async (path: string) => readFileWithoutSymlink(join(pathsFor(this.#config, runId).checkout, path)).then(String, (error: unknown) => {
      if (!isMissing(error)) throw error;
      return undefined;
    });
    const base = async (path: string) => baseFile(this.#config, runId, path);
    const [manifest, lock] = [await left(manifestFile), await left(lockFile)];
    // The lock file an earlier turn left counts only with the packages it installed.
    if (manifest !== undefined && lock !== undefined && await isThere(this.#installedDir(keyOf(manifest, lock)))) return { manifest, lock, settled: true };
    const former = await base(lockFile);
    return { manifest, lock: former, settled: former !== undefined && manifest === await base(manifestFile) };
  }

  /** The lock file of a checkout is what npm made of its manifest, whatever the agent left there. */
  async #writeLock(runId: string, lock: string | undefined): Promise<void> {
    const path = join(pathsFor(this.#config, runId).checkout, lockFile);
    await rm(path, { force: true, recursive: true });
    if (lock !== undefined) await writeFile(path, lock, { mode: 0o644, flag: "wx" });
  }

  /** Ends an installation without a container: nothing is asked for, or it was installed before. */
  async #alreadyInstalled(request: InstallRequest, { manifest, lock, settled }: { manifest?: string; lock?: string; settled: boolean }): Promise<Result | undefined> {
    const key = manifest !== undefined && lock !== undefined && settled ? keyOf(manifest, lock) : undefined;
    if (key) {
      if (!await isThere(this.#installedDir(key))) return undefined;
    } else if (manifest !== undefined && (namesPackages(manifest) || lock !== undefined)) return undefined;
    if (!request.sha) await this.#writeLock(request.runId, lock);
    return { outcome: "packages", installed: true, ...(key ? { key } : {}), log: "" };
  }

  /** Keeps what the container installed under the name of its two files. */
  async #keepInstalled(attempt: Attempt, checkout: boolean, log: string): Promise<Result> {
    const { out, wanted } = this.#attemptPaths(attempt);
    const info = await lstat(join(out, lockFile));
    if (!info.isFile() || info.size > maxLock) throw new Error("Unexpected lock file");
    const [manifest, lock] = await Promise.all([readFile(join(wanted, manifestFile), "utf8"), readFile(join(out, lockFile), "utf8")]);
    const key = keyOf(manifest, lock);
    const root = join(this.#config.workRoot, "packages");
    await mkdir(root, { recursive: true, mode: 0o700 });
    // Another run may have installed the same files meanwhile, and be using them: hers stay.
    if (!await isThere(this.#installedDir(key))) await rename(out, this.#installedDir(key));
    await this.#installed(key);
    const kept = await Promise.all((await readdir(root)).map(async (name) => ({ name, at: (await stat(join(root, name))).mtimeMs })));
    for (const { name } of kept.sort((a, b) => b.at - a.at).slice(maxInstalled)) await rm(join(root, name), { recursive: true, force: true });
    if (checkout) await this.#writeLock(attempt.runId, lock);
    return { outcome: "packages", installed: true, key, log };
  }

  /** What the browser saw, once every picture it names is a bounded regular file; the pictures stay with the attempt. */
  async #playResult(key: Attempt, sha: string): Promise<Result> {
    const files = this.#attemptPaths(key);
    const info = await lstat(files.playReport);
    if (!info.isFile() || info.size > maxReadResult) throw new Error("Unexpected report file");
    const report = playReport.parse(JSON.parse(await readFile(files.playReport, "utf8")));
    for (const { file } of report.visits.flatMap(({ shots }) => shots)) {
      const picture = await lstat(join(files.out, file));
      if (!picture.isFile() || picture.nlink !== 1 || picture.size > maxPicture) throw new Error("Unexpected picture file");
    }
    await rm(files.pictures, { force: true, recursive: true });
    await rename(files.out, files.pictures);
    return { outcome: "play", sha, report };
  }

  /** The pictures of a finished look, in the order of its report. */
  async #picturesOf(key: Attempt): Promise<{ dir: string; files: string[] }> {
    const result = await this.#storedResult(key);
    if (result?.outcome !== "play") throw new Error("That attempt has no pictures");
    return { dir: this.#attemptPaths(key).pictures, files: result.report.visits.flatMap(({ shots }) => shots.map(({ file }) => file)) };
  }

  async #storedResult(key: Attempt): Promise<Result | undefined> {
    const { result } = this.#attemptPaths(key);
    try {
      return resultSchema.parse(JSON.parse(await readFile(result, "utf8")));
    } catch (error) {
      if (!isMissing(error)) throw error;
      return undefined;
    }
  }

  async #status(key: Attempt): Promise<WorkerResponse> {
    const name = containerName(key);
    const saved = await this.#storedResult(key);
    if (saved) {
      await removeContainer(name);
      await this.#clearInputs(key);
      return { ok: true, state: "finished", result: saved };
    }
    if (!await exists(name)) return missing;

    const state = await checkedPodman(["inspect", "--type=container", "--format", "{{.State.Status}} {{.State.ExitCode}}", "--", name], "inspect attempt");
    const [status, code] = state.split(" ");
    if (status === "running") return { ok: true, state: "running" };
    if ((status !== "exited" && status !== "stopped") || !code || !/^\d+$/.test(code)) {
      await removeContainer(name);
      await this.#clearInputs(key);
      return missing;
    }

    const files = this.#attemptPaths(key);
    const meta = metadataSchema.parse(JSON.parse(await readFile(files.metadata, "utf8")));
    let result: Result;
    if (meta.kind === "verify") {
      // The script's output may contain repository details. Keep it out of the protocol.
      result = { outcome: "verification", sha: meta.sha, passed: code === "0" };
    } else if (meta.kind === "check") {
      // The next dev turn needs to know why a check is red: here the end of its output is part of the result.
      const logs = await podman(["logs", "--tail", "400", "--", name], 4 * 1024 * 1024);
      const tests = await this.#reportedTests(files.checkReport);
      result = {
        outcome: "check", sha: meta.sha, passed: code === "0", exitCode: Number(code),
        log: logs.code === 0 ? logs.stdout.slice(-maxCheckLog) : "The output of the check could not be read.",
        ...(tests ? { tests } : {}),
      };
    } else if (meta.kind === "install") {
      const logs = await podman(["logs", "--tail", "60", "--", name], 1024 * 1024);
      const log = logs.stdout.trim().slice(-maxCheckLog);
      result = { outcome: "interrupted", message: ("The packages could not be installed. " + log).slice(0, 500) };
      if (code === "0") {
        try {
          result = await this.#keepInstalled(key, meta.checkout, log);
        } catch (error) {
          process.stderr.write(JSON.stringify({ event: "install_failed", attemptId: key.attemptId, reason: error instanceof Error ? error.message : "unknown" }) + "\n");
        }
      }
      // The verdict of the installer on the files. Anything else is a network that failed, or a container that was stopped.
      if (code === "1") result = { outcome: "packages", installed: false, log };
    } else if (meta.kind === "play") {
      try {
        if (code !== "0") throw new Error("The player failed");
        result = await this.#playResult(key, meta.sha);
      } catch {
        // The application shares this container: what it broke there is no proof of anything. Another try may do better.
        const logs = await podman(["logs", "--tail", "20", "--", name], 1024 * 1024);
        process.stderr.write(JSON.stringify({ event: "play_failed", attemptId: key.attemptId, code, log: logs.stdout.slice(-1000) }) + "\n");
        result = { outcome: "interrupted", message: "The browser did not produce a usable report." };
      }
    } else {
      result = { outcome: "interrupted", message: "Provider did not produce a usable terminal response." };
      if (code === "0") {
        try {
          if (meta.output) result = await this.#readResult(files.readResult);
          else {
            const logs = await podman(["logs", "--", name], 32 * 1024);
            if (logs.code === 0) result = providerResultSchema.parse(JSON.parse(logs.stdout.trim()));
          }
        } catch {
          result = { outcome: "blocked", message: "Provider response did not match the worker protocol." };
        }
      }
    }
    await atomicJSON(files.result, result);
    await removeContainer(name);
    await this.#clearInputs(key);
    return { ok: true, state: "finished", result };
  }

  async #start(request: StartRequest): Promise<WorkerResponse> {
    const config = this.#config;
    const { runId } = request;
    const name = containerName(request);
    const attempt = this.#attemptPaths(request);
    const previous = await this.#status(request);
    if (!("state" in previous) || previous.state !== "missing") return previous;
    const output = request.op === "start" ? request.output : undefined;
    const kind: Kind = request.op !== "start" ? "check" : output ? "read" : "write";
    const wanted = request.op === "installStart" ? await this.#wanted(request) : undefined;
    if (request.op === "installStart" && wanted) {
      const result = await this.#alreadyInstalled(request, wanted);
      if (result) {
        await mkdir(attempt.dir, { mode: 0o700, recursive: true });
        await atomicJSON(attempt.result, result);
        return { ok: true, state: "finished", result };
      }
    }
    if ((await liveNames(kind)).length >= config.slots[kind]) throw new Error(`No free ${kind} slot in the worker`);

    const timeoutMs = request.op === "playStart" ? playTimeoutMs : request.op === "installStart" ? installTimeoutMs
      : request.op !== "start" ? config.verifyTimeoutMs : Math.min(config.attemptTimeoutMs, request.timeoutMs ?? Infinity);
    const args = sharedArgs(name, runId, timeoutMs, kind, request.op === "start" || request.op === "installStart");
    const metadata = request.op === "start" ? { kind: "provider", provider: request.provider, ...(output ? { output } : {}) }
      : request.op === "installStart" ? { kind: "install", checkout: request.sha === undefined }
      : { kind: { checkStart: "check", verifyStart: "verify", playStart: "play" }[request.op], sha: request.sha };
    await mkdir(attempt.dir, { mode: 0o700, recursive: true });
    await this.#clearInputs(request);
    if (request.op === "checkStart") {
      const archive = await trustedSpoolFile(config, runId, "candidate.tar");
      await copyFile(archive, attempt.archive, constants.COPYFILE_EXCL);
      await chmod(attempt.archive, 0o600);
      // A tool may keep a cache among the packages; nothing of it outlives the check.
      if (request.packages) args.push(...candidatePackages(await this.#installed(request.packages), "O"));
      if (request.report) {
        await mkdir(attempt.out, { mode: 0o700 });
        args.push("--volume", `${attempt.out}:/out:rw`, "--env", "NEON_REPORT=/out/tests.xml");
      }
      args.push("--volume", `${attempt.archive}:/run/neon-candidate.tar:ro`,
        "--entrypoint", "/bin/sh", config.image, "-e", "-c", checker, "neon-check", request.command);
    } else if (request.op === "installStart") {
      if (wanted?.manifest === undefined) throw new Error("There is nothing to install");
      const { manifest, lock } = wanted;
      for (const dir of [attempt.wanted, attempt.out]) await mkdir(dir, { mode: 0o700 });
      await writeFile(join(attempt.wanted, manifestFile), manifest, { mode: 0o600 });
      if (lock !== undefined) await writeFile(join(attempt.wanted, lockFile), lock, { mode: 0o600 });
      args.push(
        "--volume", `${attempt.wanted}:/run/wanted:ro`, "--volume", `${installerPath}:/opt/install/install.js:ro`, "--volume", `${attempt.out}:/out:rw`,
        "--entrypoint", "/usr/local/bin/node", config.image, "/opt/install/install.js", "/run/wanted", "/out", ...(request.sha ? [] : [request.before]),
      );
    } else if (request.op === "playStart") {
      if (!config.browserImage) throw new Error("This worker has no browser image");
      const archive = await trustedSpoolFile(config, runId, "candidate.tar");
      await copyFile(archive, attempt.archive, constants.COPYFILE_EXCL);
      await chmod(attempt.archive, 0o600);
      await mkdir(attempt.out, { mode: 0o700 });
      await atomicJSON(attempt.play, { app: request.app, visits: request.visits, timeoutMs: timeoutMs - 60_000 } satisfies PlayRequest);
      if (request.packages) args.push(...candidatePackages(await this.#installed(request.packages), "ro"));
      args.push(
        ...sourceVolumes(config.sourcesDir, request.app.sources),
        "--volume", `${attempt.archive}:/run/neon-candidate.tar:ro`, "--volume", `${attempt.play}:/run/neon-play.json:ro`,
        "--volume", `${playerPath}:/opt/look/player.js:ro`, "--volume", `${attempt.out}:/out:rw`,
        "--entrypoint", "/bin/sh", config.browserImage, "-e", "-c", player, "neon-play", request.app.data ?? "",
      );
    } else if (request.op === "verifyStart") {
      const archive = await trustedSpoolFile(config, runId, "candidate.tar");
      const script = await trustedSpoolFile(config, runId, "verify.sh");
      // The spool is readable by a host supplementary group. The sandbox
      // runs with only the worker's primary group, using private copies.
      await Promise.all([copyFile(archive, attempt.archive, constants.COPYFILE_EXCL), copyFile(script, attempt.script, constants.COPYFILE_EXCL)]);
      await Promise.all([chmod(attempt.archive, 0o600), chmod(attempt.script, 0o600)]);
      args.push(
        "--volume", `${attempt.archive}:/run/neon-candidate.tar:ro`,
        "--volume", `${attempt.script}:/run/neon-verify.sh:ro`,
        "--entrypoint", "/bin/sh", config.image, "-e", "-c", verifier,
      );
    } else {
      // Who searches the web has nothing of the project to give away.
      const checkout = request.search ? undefined : await ensureCheckout(config, runId, request.baseSha);
      const fixture = request.quotaFixture === true;
      const image = fixture ? config.quotaFixtureImage : config.image;
      if (!image || (fixture && (request.provider !== "codex" || request.resumeId))) {
        throw new Error("Quota fixture is unavailable for this attempt");
      }
      if (output) {
        await mkdir(attempt.out, { mode: 0o700 });
        args.push(...(checkout ? ["--volume", `${checkout}:/workspace:ro`] : ["--tmpfs", "/workspace:rw,nosuid,nodev,size=16m,mode=0700,U"]), "--volume", `${attempt.out}:/out:rw`);
      } else if (checkout) {
        args.push("--volume", `${checkout}:/workspace:rw`, "--volume", `${join(checkout, ".git")}:/workspace/.git:ro`,
          "--tmpfs", `${scratch}:rw,nosuid,nodev,size=512m,mode=0700,U`);
      }
      args.push(
        "--volume", `${attempt.request}:/run/neon-request.json:ro`,
        "--workdir", "/workspace",
      );
      if (request.packages && checkout) {
        const installed = await this.#installed(request.packages);
        // Podman makes no directory in a checkout it mounts read-only.
        await mkdir(join(checkout, "node_modules"), { recursive: true });
        args.push("--volume", `${installed}:/workspace/node_modules:${output ? "ro" : "O"}`);
      }
      args.push(...sourceVolumes(config.sourcesDir, request.sources));
      const pictures = request.pictures === undefined ? undefined : await this.#picturesOf({ runId, attemptId: request.pictures });
      if (pictures) args.push("--volume", `${pictures.dir}:/shots:ro`);
      const codex = request.provider === "codex";
      const home = codex ? config.codexHome : config.claudeHome;
      if (!fixture) args.push("--volume", `${home}:/auth:rw`);
      args.push("--env", codex ? "CODEX_HOME=/auth" : "CLAUDE_CONFIG_DIR=/auth");
      args.push(
        "--entrypoint", "/bin/sh", image, "-e", "-c",
        "exec /usr/local/bin/node /opt/neon/dist/src/cli.js provider </run/neon-request.json",
      );
      await atomicJSON(attempt.request, {
        provider: request.provider, cwd: "/workspace", prompt: request.prompt, resumeId: request.resumeId,
        model: request.model, effort: request.effort, output, search: request.search,
        ...(pictures ? { pictures: pictures.files.map((file) => `/shots/${file}`) } : {}),
        // The provider stops a little before its container, so that a timeout still leaves a usable result.
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: Math.max(5000, timeoutMs - 15_000) }),
      });
    }
    await atomicJSON(attempt.metadata, metadata);
    try {
      await checkedPodman(args, "create confined attempt");
      await checkedPodman(["start", "--", name], "start confined attempt");
    } catch (error) {
      await removeContainer(name);
      await this.#clearInputs(request);
      throw error;
    }
    return { ok: true, state: "running" };
  }

  async handle(request: WorkerRequest): Promise<WorkerResponse> {
    switch (request.op) {
      case "start":
      case "verifyStart":
      case "checkStart":
      case "playStart":
      case "installStart":
        return this.#start(request);
      case "status":
        return this.#status(request);
      case "stop":
        await removeContainer(containerName(request));
        await this.#clearInputs(request);
        return missing;
      case "reconcile":
        for (const name of await liveNames()) await removeContainer(name);
        if ((await liveNames()).length > 0) throw new Error("Managed containers remain after reconciliation");
        return { ok: true, reconciled: true };
      case "candidate": {
        if ((await liveNames("write", request.runId)).length > 0) throw new Error("Candidate checkout is still in use");
        const result = await this.#storedResult(request);
        if (result?.outcome !== "candidate" && result?.outcome !== "install") throw new Error("Attempt has no candidate result");
        return { ok: true, files: await candidateChanges(this.#config, request.runId) };
      }
      case "picture": {
        const { dir, files } = await this.#picturesOf(request);
        const path = join(dir, request.file);
        if (!files.includes(request.file)) throw new Error("That attempt has no such picture");
        const info = await lstat(path);
        if (!info.isFile() || info.size > maxSentPicture) throw new Error("That picture is too large to send");
        return { ok: true, picture: (await readFile(path)).toString("base64") };
      }
    }
  }
}
