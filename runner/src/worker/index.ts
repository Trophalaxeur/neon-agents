import { lstat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { dirname } from "node:path";
import { WorkerRunner } from "./runner.js";
import { requestSchema, responseSchema, workerConfigSchema } from "./protocol.js";
import type { WorkerConfig, WorkerRequest, WorkerResponse } from "./protocol.js";
import { initializePaths } from "./workspace.js";

export type { WorkerConfig, WorkerRequest, WorkerResponse } from "./protocol.js";

const MAX_REQUEST = 1024 * 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;
const FRAME_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 540_000;

function readFrame(socket: Socket, limit: number, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timeout = setTimeout(() => fail(new Error("Worker socket timed out")), timeoutMs);
    function done() {
      clearTimeout(timeout);
      socket.off("data", receive);
      socket.off("error", fail);
      socket.off("end", ended);
      socket.off("close", ended);
    }
    function fail(error: Error) {
      done();
      reject(error);
    }
    function ended() {
      fail(new Error("Incomplete worker message"));
    }
    function receive(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) {
        fail(new Error("Worker message too large"));
        return;
      }
      chunks.push(chunk);
      const boundary = chunk.indexOf(10);
      if (boundary < 0) return;
      done();
      if (boundary !== chunk.length - 1) {
        reject(new Error("Worker connection accepts one message"));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).subarray(0, -1).toString("utf8")));
      } catch {
        reject(new Error("Malformed worker message"));
      }
    }
    socket.on("data", receive);
    socket.on("error", fail);
    socket.on("end", ended);
    socket.on("close", ended);
  });
}

export async function requestWorker(socketPath: string, req: WorkerRequest): Promise<WorkerResponse> {
  const request = JSON.stringify(requestSchema.parse(req)) + "\n";
  if (Buffer.byteLength(request) > MAX_REQUEST) throw new Error("Worker request exceeds the protocol size");
  const connection = createConnection(socketPath);
  connection.on("error", () => { /* readFrame handles errors while awaiting the reply. */ });
  try {
    const response = readFrame(connection, MAX_RESPONSE, REQUEST_TIMEOUT_MS);
    connection.write(request);
    return responseSchema.parse(await response);
  } finally {
    connection.destroy();
  }
}

export async function startWorker(input: unknown): Promise<Server> {
  const config = workerConfigSchema.parse(input);
  await initializePaths(config);
  const inherited = process.env.LISTEN_PID !== undefined || process.env.LISTEN_FDS !== undefined;
  if (inherited && (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1")) {
    throw new Error("Expected one systemd worker socket");
  }
  if (inherited) {
    const socket = await lstat(config.socketPath);
    if (!socket.isSocket() || (socket.mode & 0o077) !== 0) throw new Error("Worker socket must be private to the controller");
  } else {
    const parent = await lstat(dirname(config.socketPath));
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) {
      throw new Error("Standalone worker socket requires a worker-owned private directory");
    }
  }

  const runner = new WorkerRunner(config);
  let queue: Promise<void> = Promise.resolve();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => { /* An abandoned command remains reconcilable. */ });
    const connection = readFrame(socket, MAX_REQUEST, FRAME_TIMEOUT_MS);
    void connection.then(
      (frame) => {
        const request = requestSchema.safeParse(frame);
        if (!request.success) {
          socket.end(JSON.stringify({ ok: false, error: "Unsupported worker request" }) + "\n");
          return;
        }
        queue = queue.then(async () => {
          let response: WorkerResponse;
          try {
            response = await runner.handle(request.data);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Worker operation failed";
            response = { ok: false, error: message.slice(0, 1024) };
          }
          socket.end(JSON.stringify(response) + "\n");
        });
      },
      () => socket.end(JSON.stringify({ ok: false, error: "Malformed worker request" }) + "\n"),
    );
  });
  server.maxConnections = 16;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const ready = () => {
      server.off("error", reject);
      resolve(server);
    };
    if (inherited) server.listen({ fd: 3 }, ready);
    else server.listen(config.socketPath, ready);
  });
}
