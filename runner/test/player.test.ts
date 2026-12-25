import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { playReport, type App, type PlayRequest, type Visit } from '../src/look.js';

const player = fileURLToPath(new URL('../src/worker/player.js', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const browser = process.env.LOOK_BROWSER ?? '/usr/bin/google-chrome-stable';

const server = `
import { createServer } from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';
const titles = () => { try { return readFileSync('titles.txt', 'utf8').split('\\n').filter(Boolean); } catch { return []; } };
createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/add') {
    appendFileSync('titles.txt', url.searchParams.get('title') + '\\n');
    response.writeHead(303, { location: '/' }).end();
    return;
  }
  if (url.pathname === '/mark') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="icon" href="data:,">'
    + '<style>.on { background: url(/mark.svg) }</style><h1 ' + (url.search ? 'class="on"' : '') + ' onclick="this.className = \\'on\\'">Mark</h1>');
  if (url.pathname === '/mark.svg') return void setTimeout(() => response.writeHead(200, { 'content-type': 'image/svg+xml' })
    .end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><circle cx="4" cy="4" r="4" fill="red"/></svg>'), 400);
  if (url.pathname !== '/') return void response.writeHead(404).end();
  response.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="icon" href="data:,"><h1>Shelf</h1>'
    + (titles().length ? '<ul>' + titles().map((title) => '<li>' + title + '</li>').join('') + '</ul>' : '<p>Nothing yet</p>')
    + '<form action="/add"><label>Title <input name="title"></label><button>Add</button></form><img src="/cover.png" alt="Cover">'
    + '<button onclick="if (confirm(\\'Sure?\\')) document.title = document.querySelector(\\'h1\\').textContent = \\'Gone\\'">Clear</button>'
    + '<script>setTimeout(() => { throw new Error("late trouble"); })</script>');
}).listen(process.env.PORT, () => console.log('ready'));
`;

async function play(t: TestContext, app: Pick<App, 'start' | 'port'>, visits: Visit[]) {
  const dir = mkdtempSync(join(tmpdir(), 'neon-player-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [application, out, request] = [join(dir, 'app'), join(dir, 'out'), join(dir, 'play.json')];
  mkdirSync(application);
  mkdirSync(out);
  writeFileSync(join(application, 'server.mjs'), server);
  writeFileSync(request, JSON.stringify({ app, visits, timeoutMs: 40_000 } satisfies PlayRequest));
  await promisify(execFile)(process.execPath, [player, request, application, out], { env: { ...process.env, LOOK_BROWSER: browser }, timeout: 60_000 });
  return { out, report: playReport.parse(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))) };
}

const step = (action: Visit['steps'][number]['action'], target = '', value = '') => ({ action, target, value });

test('the browser image and the player use the same Playwright', () => {
  const { devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
  assert.ok(readFileSync(join(root, 'Containerfile.browser'), 'utf8').includes(' playwright-core@' + devDependencies['playwright-core'] + ' '));
});

// Below the ports Linux gives to outgoing connections: there, another program could answer in place of the application.
const [bookPort, deadPort, markPort] = [21_731, 21_732, 21_733];

test('a visit is played as a person would, and the report says what failed', { skip: !existsSync(browser) && 'no browser here' }, async (t) => {
  const { out, report } = await play(t, { start: 'node server.mjs', port: bookPort }, [
    { name: 'Add a book', steps: [
      step('open', '/'), step('see', 'text="Nothing yet"'), step('type', 'role=textbox[name="Title"]', 'Dune'), step('click', 'role=button[name="Add"]'),
      step('see', 'role=listitem >> text=Dune'), step('gone', 'text="Nothing yet"'), step('show', '', 'one book'), step('click', 'text="Clear"'), step('see', 'role=heading[name="Gone"]'),
    ] },
    { name: 'Come back', steps: [step('open', '/'), step('see', 'text="Emma"'), step('see', 'text="Dune"'), step('open', 'https://example.org/'), step('click', 'text="Add"')] },
    { name: 'On a phone', steps: [step('open', '/'), step('resize', '', 'narrow'), step('show', 'role=button[name="Add"]', 'the form'), step('resize', '', 'wide'), step('resize', '', 'tiny')] },
  ]);
  assert.equal(report.started, true);
  assert.equal(report.log, 'ready');
  const [first, second, third] = report.visits;
  assert.deepEqual(first!.steps.filter(({ ok }) => !ok), []);
  assert.deepEqual(first!.shots.map(({ about }) => about), ['one book', 'the end of the visit']);
  assert.ok(first!.text.startsWith('Gone\n'));
  assert.ok(first!.errors.some((error) => /^HTTP 404: GET .*cover\.png$/.test(error)) && first!.errors.includes('Uncaught error: late trouble'), first!.errors.join('\n'));
  // What is only looked for does not stop the visit; a page elsewhere does.
  assert.deepEqual(second!.steps.map(({ ok }) => ok), [true, false, true, false, false]);
  assert.deepEqual(second!.steps.slice(3).map(({ error }) => error), ['Only pages of the application can be opened.', 'Not tried: an earlier step failed.']);
  assert.deepEqual(second!.shots, [{ file: '3.png', about: 'where the visit stopped' }]);
  assert.deepEqual(third!.steps.map(({ ok }) => ok), [true, true, true, true, false]);
  // Bytes 16 to 19 of a PNG hold its width.
  assert.deepEqual(['4.png', '5.png'].map((file) => readFileSync(join(out, file)).readUInt32BE(16)), [390, 1280]);
  for (const file of ['1.png', '2.png', '3.png']) assert.equal(readFileSync(join(out, file)).subarray(1, 4).toString(), 'PNG');
});

test('a picture waits for the images the last step called for', { skip: !existsSync(browser) && 'no browser here' }, async (t) => {
  const { out, report } = await play(t, { start: 'node server.mjs', port: markPort }, [
    { name: 'Mark', steps: [step('open', '/mark'), step('click', 'text="Mark"')] },
    { name: 'Marked from the start', steps: [step('open', '/mark?on')] },
  ]);
  assert.deepEqual(report.visits.flatMap(({ errors, steps }) => [...errors, ...steps.filter(({ ok }) => !ok)]), []);
  const [clicked, loaded] = ['1.png', '2.png'].map((file) => readFileSync(join(out, file)));
  assert.ok(clicked!.equals(loaded!));
});

test('an application that stops at once is reported with what it said', async (t) => {
  const { report } = await play(t, { start: 'echo "no such book" >&2; exit 4', port: deadPort }, [{ name: 'Open', steps: [step('open', '/')] }]);
  assert.deepEqual(report, { started: false, log: 'no such book\n\nThe application stopped (exit code 4).', visits: [] });
});
