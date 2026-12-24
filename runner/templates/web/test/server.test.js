import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/server.js';

test('the page is served, and nothing outside public/ is', async (t) => {
  const server = createApp().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;
  const page = await fetch(address + '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(await page.text(), /<title>[^<]+<\/title>/);
  assert.equal((await fetch(address + '/missing.js')).status, 404);
  assert.equal((await fetch(address + '/..%2fpackage.json')).status, 404);
});
