// Runs in the browser image, mounted beside its `playwright-core`: starts the application, plays the visits, and writes
// `report.json` and the pictures in `/out`. It imports nothing else, so that the image needs no other part of Neon.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium, type Browser, type Page, type Request } from 'playwright-core';
import type { PlayReport, PlayRequest, Visit } from '../look.js';

type Seen = PlayReport['visits'][number];

const [requestFile, root, out] = process.argv.slice(2);
if (!requestFile || !root || !out) throw new Error('Expected a request file, the application and an output directory');

const startMs = 20_000;
const stepMs = 5000;
/** What is still loading after that is left out of the picture: some pages keep a request open for ever. */
const loadMs = 2000;
const maxShots = 3;
const maxErrors = 20;
/** Width of the window, by the name a `resize` step gives it; a visit starts wide. */
const widths = { wide: 1280, narrow: 390 };
const windowHeight = 800;
/** A long page is cut there: beyond it a picture is too small to read. */
const maxHeight = 2400;

const { app, visits, timeoutMs } = JSON.parse(readFileSync(requestFile, 'utf8')) as PlayRequest;
const deadline = Date.now() + timeoutMs;
const address = 'http://localhost:' + app.port;

let printed = '';
let exited: string | undefined;
const child = spawn('/bin/bash', ['-o', 'pipefail', '-c', app.start], {
  cwd: root, env: { PATH: process.env.PATH, HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8', PORT: String(app.port) }, stdio: ['ignore', 'pipe', 'pipe'],
  // A group of its own: what it started stops with it.
  detached: true,
});
for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { printed = (printed + chunk.toString('utf8')).slice(-4000); });
child.on('error', (error) => { exited = error.message; });
child.on('exit', (code, signal) => { exited = 'The application stopped (' + (signal ?? 'exit code ' + code) + ').'; });

function answers(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: 'localhost', port: app.port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function started(): Promise<boolean> {
  for (const end = Date.now() + startMs; Date.now() < end && !exited; await pause(200)) if (await answers()) return true;
  return false;
}

function reason(error: unknown): string {
  // The first lines of a Playwright error say what happened; the rest is its call log, in terminal colours.
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((line) => line.trim()).slice(0, 3).join(' ').slice(0, 500);
}

let pictures = 0;
/** What the page asked for and has not received. */
const pending = new Set<Request>();

const painted = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));

async function picture(page: Page, seen: Seen, about: string): Promise<void> {
  // An image of the style sheet is asked for when it is first shown, so right after the step that calls for it.
  await painted(page);
  for (const end = Date.now() + loadMs; pending.size && Date.now() < end;) await pause(50);
  await painted(page);
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const { width } = page.viewportSize() ?? { width: widths.wide };
  const file = ++pictures + '.png';
  await page.screenshot({
    path: join(out!, file), fullPage: true, animations: 'disabled', timeout: stepMs,
    clip: { x: 0, y: 0, width, height: Math.min(Math.max(height, 1), maxHeight) },
  });
  seen.shots.push({ file, about: about.slice(0, 200) });
}

async function act(page: Page, { action, target, value }: Visit['steps'][number], seen: Seen): Promise<void> {
  const options = { timeout: stepMs };
  // A selector that matches several elements means the first one, unless it says otherwise.
  const found = () => page.locator(target).first();
  switch (action) {
    case 'open': {
      const url = new URL(target || '/', address);
      if (url.origin !== address) throw new Error('Only pages of the application can be opened.');
      await page.goto(url.href, { timeout: 2 * stepMs, waitUntil: 'load' });
      return;
    }
    case 'click': return found().click(options);
    case 'type': return found().fill(value, options);
    case 'press': return target ? found().press(value, options) : page.keyboard.press(value);
    case 'choose': await found().selectOption(value, options); return;
    case 'see': return found().waitFor({ ...options, state: 'visible' });
    case 'gone': return found().waitFor({ ...options, state: 'hidden' });
    case 'resize':
      if (value !== 'wide' && value !== 'narrow') throw new Error('The size is `wide` or `narrow`.');
      return page.setViewportSize({ width: widths[value], height: windowHeight });
    case 'show':
      if (seen.shots.length >= maxShots - 1) throw new Error('No picture is left for this visit.');
      if (target) await found().scrollIntoViewIfNeeded(options);
      return picture(page, seen, value || 'as asked');
  }
}

async function play(browser: Browser, visit: Visit): Promise<Seen> {
  const seen: Seen = { name: visit.name, steps: [], errors: [], text: '', shots: [] };
  const wrong = (text: string) => { if (seen.errors.length < maxErrors && !seen.errors.includes(text.slice(0, 500))) seen.errors.push(text.slice(0, 500)); };
  const context = await browser.newContext({ viewport: { width: widths.wide, height: windowHeight } });
  const page = await context.newPage();
  pending.clear();
  page.on('request', (request) => { pending.add(request); });
  page.on('requestfinished', (request) => { pending.delete(request); });
  page.on('pageerror', (error) => wrong('Uncaught error: ' + reason(error)));
  // A resource that did not load is told below with its address, except the icon the browser asks for by itself.
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) wrong('Console: ' + message.text());
  });
  page.on('requestfailed', (request) => {
    pending.delete(request);
    wrong('No answer: ' + request.method() + ' ' + request.url() + ' ' + (request.failure()?.errorText ?? ''));
  });
  page.on('response', (response) => { if (response.status() >= 400) wrong('HTTP ' + response.status() + ': ' + response.request().method() + ' ' + response.url()); });
  // A person who asked for it says yes.
  page.on('dialog', (dialog) => { void dialog.accept().catch(() => undefined); });
  let stopped: string | undefined;
  for (const step of visit.steps) {
    if (Date.now() > deadline) stopped ??= 'Not tried: no time was left.';
    if (stopped) {
      seen.steps.push({ ...step, ok: false, error: stopped });
      continue;
    }
    try {
      await act(page, step, seen);
      seen.steps.push({ ...step, ok: true });
    } catch (error) {
      seen.steps.push({ ...step, ok: false, error: reason(error) });
      // What was only looked for does not keep the person from going on.
      if (!['see', 'gone', 'show'].includes(step.action)) stopped = 'Not tried: an earlier step failed.';
    }
  }
  try {
    await picture(page, seen, stopped ? 'where the visit stopped' : 'the end of the visit');
    seen.text = (await page.locator('body').innerText({ timeout: stepMs })).slice(0, 3000);
  } catch (error) {
    wrong('The page could not be read: ' + reason(error));
  }
  await context.close();
  return seen;
}

const report: PlayReport = { started: await started(), log: '', visits: [] };
if (report.started) {
  // The container is the wall: Chromium's own sandbox does not start inside it. /dev/shm is small there.
  const browser = await chromium.launch({ executablePath: process.env.LOOK_BROWSER, chromiumSandbox: false, args: ['--disable-dev-shm-usage'] });
  for (const visit of visits) report.visits.push(await play(browser, visit));
  await browser.close();
}
report.log = (printed + (exited ? '\n' + exited : '')).trim().slice(-4000);
writeFileSync(join(out, 'report.json'), JSON.stringify(report), { flag: 'wx', mode: 0o600 });
try {
  if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
} catch {
  // It had stopped by itself.
}
process.exit(0);
