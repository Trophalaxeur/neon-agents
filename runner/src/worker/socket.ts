// One JSON message per connection over a private Unix socket: how the controller talks to the services that run code
// for it under another Unix user.
import { lstat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { dirname } from "node:path";
import type { z } from "zod";

const MAX_REQUEST = 1024 * 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;
const FRAME_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 540_000;

function readFrame(socket: Socket, limit: number, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timeout = setTimeout(() => fail(new Error("Service socket timed out")), timeoutMs);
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
      fail(new Error("Incomplete service message"));
    }
    function receive(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) {
        fail(new Error("Service message too large"));
        return;
      }
      chunks.push(chunk);
      const boundary = chunk.indexOf(10);
      if (boundary < 0) return;
      done();
      if (boundary !== chunk.length - 1) {
        reject(new Error("A service connection accepts one message"));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).subarray(0, -1).toString("utf8")));
      } catch {
        reject(new Error("Malformed service message"));
      }
    }
    socket.on("data", receive);
    socket.on("error", fail);
    socket.on("end", ended);
    socket.on("close", ended);
  });
}

/** Sends one request, already validated by its schema, and returns the unvalidated response. */
export async function requestService(socketPath: string, message: unknown): Promise<unknown> {
  const request = JSON.stringify(message) + "\n";
  if (Buffer.byteLength(request) > MAX_REQUEST) throw new Error("Service request exceeds the protocol size");
  const connection = createConnection(socketPath);
  connection.on("error", () => { /* readFrame handles errors while awaiting the reply. */ });
  try {
    const response = readFrame(connection, MAX_RESPONSE, REQUEST_TIMEOUT_MS);
    connection.write(request);
    return await response;
  } finally {
    connection.destroy();
  }
}

/** Listens on the socket systemd hands over, or on one in a private directory, and answers requests one at a time. */
export async function serve<Request>(name: string, socketPath: string, schema: z.ZodType<Request>, handle: (request: Request) => Promise<unknown>): Promise<Server> {
  const inherited = process.env.LISTEN_PID !== undefined || process.env.LISTEN_FDS !== undefined;
  if (inherited && (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1")) {
    throw new Error(`Expected one systemd ${name} socket`);
  }
  if (inherited) {
    const socket = await lstat(socketPath);
    if (!socket.isSocket() || (socket.mode & 0o077) !== 0) throw new Error(`The ${name} socket must be private to the controller`);
  } else {
    const parent = await lstat(dirname(socketPath));
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) {
      throw new Error(`A standalone ${name} socket requires a private directory of its own user`);
    }
  }

  let queue: Promise<void> = Promise.resolve();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => { /* An abandoned command remains reconcilable. */ });
    void readFrame(socket, MAX_REQUEST, FRAME_TIMEOUT_MS).then(
      (frame) => {
        const request = schema.safeParse(frame);
        if (!request.success) {
          socket.end(JSON.stringify({ ok: false, error: `Unsupported ${name} request` }) + "\n");
          return;
        }
        queue = queue.then(async () => {
          let response: unknown;
          try {
            response = await handle(request.data);
          } catch (error) {
            const message = error instanceof Error ? error.message : `The ${name} operation failed`;
            response = { ok: false, error: message.slice(0, 1024) };
          }
          socket.end(JSON.stringify(response) + "\n");
        });
      },
      () => socket.end(JSON.stringify({ ok: false, error: `Malformed ${name} request` }) + "\n"),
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
    else server.listen(socketPath, ready);
  });
}
