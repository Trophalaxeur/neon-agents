// Serves the files of `public/`. What the browser cannot do alone (data that is shared or kept) gets a route here.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const types = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** The content of a public file, or undefined: a path never leads out of `public/`. */
async function publicFile(url) {
  try {
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    const file = join(root, path.endsWith('/') ? path + 'index.html' : path);
    if (!file.startsWith(root)) return undefined;
    return { type: types[extname(file)] ?? 'application/octet-stream', content: await readFile(file) };
  } catch {
    return undefined;
  }
}

export function createApp() {
  return createServer(async (request, response) => {
    const found = ['GET', 'HEAD'].includes(request.method) ? await publicFile(request.url) : undefined;
    response.writeHead(found ? 200 : 404, { 'content-type': found?.type ?? 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(request.method === 'HEAD' ? undefined : found?.content ?? 'Not found\n');
  });
}

if (import.meta.main) createApp().listen(Number(process.env.PORT ?? 3000));
