import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { execute, gitEnvironment } from "./exec.js";
import type { Change, WorkerConfig } from "./protocol.js";

/** Paths an agent may leave in its checkout and that are no part of its change, as the ignore files say. */
type Ignored = ReadonlySet<string>;
type Entry = { mode: Change["mode"]; digest: string; bytes: number };
type Manifest = Record<string, Entry>;
const MAX_ENTRIES = 20_000;
const MAX_CHECKOUT_BYTES = 256 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PATCH_BYTES = 512 * 1024;
const MAX_PATCH_FILES = 128;

export function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function safeDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || await realpath(path) !== path) throw new Error("Unsafe directory");
  return stat;
}

export async function initializePaths(config: WorkerConfig): Promise<void> {
  const roots = [config.spoolDir, config.workRoot, config.codexHome, config.claudeHome];
  for (const root of roots) {
    for (const other of roots) {
      if (root !== other && other.startsWith(root + sep)) throw new Error("Worker filesystem roots overlap");
    }
  }
  if (new Set(roots).size !== roots.length) throw new Error("Worker filesystem roots overlap");
  for (const path of [config.workRoot, config.codexHome, config.claudeHome]) {
    const stat = await safeDirectory(path);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error("Worker-owned directories must be private");
    }
  }
  const stat = await safeDirectory(config.spoolDir);
  if ((stat.mode & 0o027) !== 0 || !config.socketPath.startsWith("/")) {
    throw new Error("Controller spool permissions are unsafe");
  }
}

/** A file the controller left for a service: nobody but the controller could have written it. */
export async function trustedFile(spoolDir: string, dir: string, file: string, maxBytes = MAX_CHECKOUT_BYTES): Promise<string> {
  const parent = join(spoolDir, dir);
  const [spoolStat, runStat] = await Promise.all([safeDirectory(spoolDir), safeDirectory(parent)]);
  if (spoolStat.uid !== runStat.uid || (spoolStat.mode & 0o027) || (runStat.mode & 0o027)) {
    throw new Error("Untrusted controller spool");
  }
  const path = join(parent, file);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== spoolStat.uid || (stat.mode & 0o027)
      || stat.size === 0 || stat.size > maxBytes) {
    throw new Error("Untrusted controller spool file");
  }
  return path;
}

export function trustedSpoolFile(
  config: WorkerConfig, runId: string, file: "base.bundle" | "candidate.tar" | "verify.sh",
): Promise<string> {
  return trustedFile(config.spoolDir, runId, file, file === "verify.sh" ? 64 * 1024 : undefined);
}

export function pathsFor(config: WorkerConfig, runId: string) {
  const root = join(config.workRoot, runId);
  return { root, checkout: join(root, "checkout"), baseline: join(root, "baseline.json") };
}

export async function atomicJSON(path: string, value: unknown): Promise<void> {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
    await rename(temp, path);
    const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readFileWithoutSymlink(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) {
      throw new Error("Unexpected checkout file type or size");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function filesUnder(
  root: string, read: (path: string, mode: Entry["mode"], data: Buffer) => void, ignored: Ignored = new Set(),
): Promise<void> {
  await safeDirectory(root);
  let entries = 0;
  let bytes = 0;
  async function visit(parent: string): Promise<void> {
    const dir = await opendir(parent);
    for await (const entry of dir) {
      if (++entries > MAX_ENTRIES) throw new Error("Checkout file count limit exceeded");
      if (parent === root && entry.name === ".git") continue;
      const path = join(parent, entry.name);
      const name = relative(root, path);
      if (ignored.has(name)) continue;
      if (Buffer.byteLength(name) > 4096) throw new Error("Checkout file path too long");
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      const stat = await lstat(path);
      let mode: Entry["mode"] = "invalid";
      let data: Buffer = Buffer.alloc(0);
      if (stat.isSymbolicLink()) {
        mode = "120000";
        data = await readlink(path, { encoding: "buffer" });
      } else if (stat.isFile() && stat.nlink === 1) {
        mode = stat.mode & 0o111 ? "100755" : "100644";
        data = await readFileWithoutSymlink(path);
      }
      bytes += data.length;
      if (bytes > MAX_CHECKOUT_BYTES) throw new Error("Checkout byte limit exceeded");
      read(name, mode, data);
    }
  }
  await visit(root);
}

function identify(mode: Entry["mode"], data: Buffer): Entry {
  return { mode, digest: createHash("sha256").update(data).digest("hex"), bytes: data.length };
}

/** The part of the checkout with the most changes, two levels deep: what a program left there shows at once. */
function mostly(changes: Change[]): string {
  const counts = new Map<string, number>();
  for (const { path } of changes) {
    const place = path.split("/").slice(0, 2).join("/");
    counts.set(place, (counts.get(place) ?? 0) + 1);
  }
  return [...counts].reduce((most, item) => item[1] > most[1] ? item : most)[0];
}

export async function collectChanges(root: string, baseline: Manifest, ignored?: Ignored): Promise<Change[]> {
  const changes: Change[] = [];
  const observed = new Set<string>();
  let total = 0;
  function collect(change: Change) {
    total += change.bytes;
    changes.push(change);
    if (total > MAX_PATCH_BYTES || changes.length > MAX_PATCH_FILES) {
      throw new Error(`more than ${MAX_PATCH_FILES} files or ${MAX_PATCH_BYTES / 1024} KB changed, most of them in ${mostly(changes)}: delete what is no part of the story`);
    }
  }
  await filesUnder(root, (path, mode, data) => {
    observed.add(path);
    const file = identify(mode, data);
    const before = Object.hasOwn(baseline, path) ? baseline[path] : undefined;
    if (before && before.digest === file.digest && before.mode === mode) return;
    collect({
      path, mode, bytes: file.bytes,
      content: mode === "100644" || mode === "100755" ? data.toString("base64") : null,
    });
  }, ignored);
  for (const [path, entry] of Object.entries(baseline)) {
    if (!observed.has(path)) collect({ path, mode: entry.mode, content: null, bytes: 0 });
  }
  return changes.sort((a, b) => a.path < b.path ? -1 : Number(a.path !== b.path));
}

async function checkedGit(args: string[], maxBuffer?: number) {
  const result = await execute("git", args, gitEnvironment, 90_000, maxBuffer);
  if (result.code !== 0) throw new Error("Worker could not materialize Git base");
  return result.stdout;
}

export async function ensureCheckout(config: WorkerConfig, runId: string, baseSha: string): Promise<string> {
  const { root, checkout, baseline } = pathsFor(config, runId);
  await mkdir(root, { mode: 0o700, recursive: true });
  await safeDirectory(root);
  const marker = await readFile(baseline, "utf8").catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (marker !== undefined) {
    const previous = JSON.parse(marker) as { baseSha: string };
    if (previous.baseSha !== baseSha) throw new Error("Worker base changed for an existing run");
    await safeDirectory(checkout);
    await safeDirectory(join(checkout, ".git"));
    return checkout;
  }

  const bundle = await trustedSpoolFile(config, runId, "base.bundle");
  const temporary = join(root, `checkout-${randomUUID()}`);
  const incomplete = await lstat(checkout).then(() => true, (error: unknown) => {
    if (!isMissing(error)) throw error;
    return false;
  });
  if (incomplete) {
    // The marker is written before the first container can launch. An
    // unmarked checkout can only be an incomplete initial materialization.
    await rm(checkout, { recursive: true, force: true });
  }
  try {
    await checkedGit(["-c", "core.hooksPath=/dev/null", "clone", "--no-checkout", "--no-tags", "--no-local", "--", bundle, temporary]);
    await checkedGit(["-C", temporary, "-c", "core.hooksPath=/dev/null", "checkout", "--detach", baseSha]);
    await checkedGit(["-C", temporary, "remote", "remove", "origin"]);
    const staged = await checkedGit(["-C", temporary, "ls-files", "--stage", "-z"], 4 * 1024 * 1024);
    if (staged.split("\0").some((line) => line.startsWith("160000 "))) {
      throw new Error("Worker snapshots do not support gitlinks");
    }
    const files: Manifest = Object.create(null) as Manifest;
    await filesUnder(temporary, (path, mode, data) => { files[path] = identify(mode, data); });
    await rename(temporary, checkout);
    await atomicJSON(baseline, { baseSha, files });
    return checkout;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function baselineOf(config: WorkerConfig, runId: string): Promise<{ baseSha: string; files: Manifest }> {
  return JSON.parse(await readFile(pathsFor(config, runId).baseline, "utf8")) as { baseSha: string; files: Manifest };
}

export async function candidateChanges(config: WorkerConfig, runId: string): Promise<Change[]> {
  const { checkout } = pathsFor(config, runId);
  const { files } = await baselineOf(config, runId);
  const listed = await checkedGit(["-C", checkout, "-c", "core.fsmonitor=false", "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], 4 * 1024 * 1024);
  return collectChanges(checkout, files, new Set(listed.split("\0").filter(Boolean).map((path) => path.replace(/\/$/, ""))));
}

/** A file of the commit a checkout started from; undefined when it has none. */
export async function baseFile(config: WorkerConfig, runId: string, path: string): Promise<string | undefined> {
  const { baseSha, files } = await baselineOf(config, runId);
  return Object.hasOwn(files, path) ? checkedGit(["-C", pathsFor(config, runId).checkout, "show", `${baseSha}:${path}`], MAX_FILE_BYTES) : undefined;
}
