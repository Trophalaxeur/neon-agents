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
  if (await exists(name)) {
    await checkedPodman(["rm", "--force", "--time=2", "--volumes", "--", name], "stop and remove container");
  }
  if (await exists(name)) throw new Error("Previous container is still present");
}
