import type { Server } from "node:net";
import { WorkerRunner } from "./runner.js";
import { requestSchema, responseSchema, workerConfigSchema } from "./protocol.js";
import type { WorkerRequest, WorkerResponse } from "./protocol.js";
import { requestService, serve } from "./socket.js";
import { initializePaths } from "./workspace.js";

export type { WorkerConfig, WorkerRequest, WorkerResponse } from "./protocol.js";

export async function requestWorker(socketPath: string, req: WorkerRequest): Promise<WorkerResponse> {
  return responseSchema.parse(await requestService(socketPath, requestSchema.parse(req)));
}

export async function startWorker(input: unknown): Promise<Server> {
  const config = workerConfigSchema.parse(input);
  await initializePaths(config);
  const runner = new WorkerRunner(config);
  return serve("worker", config.socketPath, requestSchema, (request) => runner.handle(request));
}
