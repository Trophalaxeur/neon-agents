import { join } from "node:path";
import { execute, workerEnvironment } from "./exec.js";

export function podman(argv: string[], maxBuffer?: number, timeoutMs = 30_000) {
  return execute("podman", ["--cgroup-manager=cgroupfs", ...argv], workerEnvironment, timeoutMs, maxBuffer);
}

export async function checkedPodman(argv: string[], action: string): Promise<string> {
  const result = await podman(argv);
  if (result.code !== 0) throw new Error(`Podman could not ${action}`);
  return result.stdout.trim();
}

export async function exists(name: string): Promise<boolean> {
  const { code } = await podman(["container", "exists", name]);
  if (code > 1) throw new Error("Podman could not confirm container state");
  return code === 0;
}

export async function removeContainer(name: string): Promise<void> {
  // Podman refuses once to remove a container whose monitor was killed, as systemd does when it stops the service.
  for (let tries = 0; tries < 2 && await exists(name); tries++) await podman(["rm", "--force", "--time=2", "--volumes", "--", name]);
  if (await exists(name)) throw new Error("Previous container is still present");
}

/** Outside data, read-only: what its owner writes there while the container runs is seen at once. */
export function sourceVolumes(dir: string | undefined, names: string[] = []): string[] {
  if (names.length && !dir) throw new Error("This service has no outside data");
  return names.flatMap((name) => ["--volume", `${join(dir!, name)}:/sources/${name}:ro`]);
}
