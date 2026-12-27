import type { Server } from 'node:net';
import { requestService, serve } from '../worker/socket.js';
import { AppHost } from './host.js';
import { appsConfigSchema, appsRequestSchema, appsResponseSchema, type AppsRequest, type AppsResponse } from './protocol.js';

const watchMs = 60_000;

export async function requestApps(socketPath: string, request: AppsRequest): Promise<AppsResponse> {
  return appsResponseSchema.parse(await requestService(socketPath, appsRequestSchema.parse(request)));
}

export async function startApps(input: unknown): Promise<Server> {
  const config = appsConfigSchema.parse(input);
  const host = new AppHost(config);
  const server = await serve('test environment', config.socketPath, appsRequestSchema, (request) => host.handle(request));
  void host.watch(true);
  const timer = setInterval(() => { void host.watch(); }, watchMs);
  server.once('close', () => clearInterval(timer));
  return server;
}
