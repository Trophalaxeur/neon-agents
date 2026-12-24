// Static, read-only dashboard: an index of runs, control state, hypotheses and refusals, plus one
// report per run. A timer regenerates it from a read-only state handle; the web server only serves
// files, so the dashboard can show Neon but never act on it (actions go through GitHub).
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { State } from '../state.js';
import { badge, duration, e, renderRunHtml, style, time, tone } from './html.js';
import { traceRun, type RunTrace } from './projection.js';

function atomicWrite(path: string, content: string): void {
  const temporary = path + '.tmp';
  writeFileSync(temporary, content, { mode: 0o640 });
  renameSync(temporary, path);
}

export function renderIndexHtml(input: {
  /** Every repository, by id. */
  repos: ReadonlyMap<number, string>; generatedAt: number; traces: RunTrace[]; control: ReturnType<State['getControl']>; frozen: string | undefined;
  holds: { provider: string; until?: number }[]; refusals: ReturnType<State['listEvents']>;
}): string {
  const { traces, control, repos } = input;
  const names = [...repos.values()].join(', ');
  const issue = (repoId: number | undefined, number: number | undefined) => e(repos.get(repoId ?? 0)?.split('/').at(-1)) + ' #' + e(number);
  const state = input.frozen !== undefined ? badge('frozen', 'bad') + ' ' + e(input.frozen)
    : control.paused ? badge(control.actor === 'controller' ? 'paused by a circuit breaker' : 'paused by the operator', control.actor === 'controller' ? 'bad' : 'warn')
      + ' ' + e(control.reason) + ' <span class="muted">since ' + e(time(control.changedAt)) + '</span>'
    : badge('running', 'ok');
  const runs = [...traces].sort((a, b) => b.run.updatedAt - a.run.updatedAt).map((trace) => {
    const waits = Object.values(trace.metrics.waitMs).reduce((total, ms) => total + ms, 0);
    return '<tr><td>' + issue(trace.run.repoId, trace.run.issueNumber) + '</td><td><a href="runs/' + e(trace.run.runId) + '.html">' + e(trace.run.title) + '</a></td>'
      + '<td>' + badge(trace.run.status, tone(trace.run.status)) + '</td><td>' + e(trace.run.stage) + '</td>'
      + '<td>' + e(trace.path.current.blocker) + '</td><td class="num">' + e(duration(trace.metrics.activeMs)) + '</td>'
      + '<td class="num">' + e(duration(waits)) + '</td><td class="num">' + e(trace.metrics.attempts) + '</td>'
      + '<td class="num">' + e(trace.metrics.refusals) + '</td><td>' + (trace.lineage.pr ? '#' + e(trace.lineage.pr) : '—') + '</td>'
      + '<td class="mono">' + e(time(trace.run.updatedAt)) + '</td></tr>';
  }).join('');
  const hypotheses = traces.flatMap((trace) => trace.hypotheses.map((item) => ({ ...item, issue: issue(trace.run.repoId, trace.run.issueNumber), runId: trace.run.runId })))
    .sort((a, b) => b.at - a.at)
    .map((item) => '<tr><td>' + item.issue + ' <b>' + e(item.id) + '</b></td><td>' + e(item.choice) + '</td><td>' + e(item.reason) + '</td>'
      + '<td>' + e(item.alternatives.join('; ') || '—') + '</td><td><a href="runs/' + e(item.runId) + '.html">run</a></td></tr>').join('');
  const refusals = input.refusals.slice(-50).reverse().map((event) => '<tr><td class="mono">' + e(time(event.at)) + '</td><td>' + issue(event.repoId, event.issueNumber)
    + '</td><td><code>' + e(event.data.rule) + '</code></td><td>' + e(event.data.reason) + '</td><td>' + e(event.actor) + '</td></tr>').join('');
  const holds = input.holds.map((hold) => '<li>' + e(hold.provider) + ': ' + (hold.until && hold.until > input.generatedAt
    ? badge('held until ' + time(hold.until), 'warn') : badge('available', 'ok')) + '</li>').join('');
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta http-equiv="refresh" content="60"><title>Neon</title><style>' + style + '</style></head><body>'
    + '<header><h1>Neon</h1><p>' + e(names) + '</p><p class="muted">Read-only view generated ' + e(time(input.generatedAt))
    + ' from the local journal. Every action goes through GitHub.</p></header>'
    + '<section><h2>Controller</h2><p>' + state + '</p><ul>' + (holds || '<li class="muted">No provider quota hold recorded.</li>') + '</ul></section>'
    + '<section><h2>Runs</h2><table><thead><tr><th>Issue</th><th>Title</th><th>Status</th><th>Stage</th><th>Current</th><th>Active</th><th>Waiting</th>'
    + '<th>Attempts</th><th>Refusals</th><th>PR</th><th>Updated</th></tr></thead><tbody>'
    + (runs || '<tr><td colspan="11" class="muted">No run yet.</td></tr>') + '</tbody></table></section>'
    + '<section><h2>Hypothesis register</h2><table><thead><tr><th>ID</th><th>Choice</th><th>Reason</th><th>Alternatives</th><th></th></tr></thead><tbody>'
    + (hypotheses || '<tr><td colspan="5" class="muted">No hypothesis recorded.</td></tr>') + '</tbody></table></section>'
    + '<section><h2>Refused commands without a run</h2><table><thead><tr><th>At</th><th>Issue</th><th>Rule</th><th>Reason</th><th>Actor</th></tr></thead><tbody>'
    + (refusals || '<tr><td colspan="5" class="muted">None.</td></tr>') + '</tbody></table></section></body></html>\n';
}

/** Writes index.html and runs/<run id>.html; reports of runs that no longer exist are removed. */
export function writeSite(state: State, outDir: string, repos: ReadonlyMap<number, string>, frozen: string | undefined,
  now: number = Date.now()): { runs: number } {
  const runsDir = join(outDir, 'runs');
  mkdirSync(runsDir, { recursive: true, mode: 0o2750 });
  const traces = state.listRuns().filter((run) => repos.has(run.repoId)).map((run) => traceRun(state, run.runId, now));
  const keep = new Set<string>();
  for (const trace of traces) {
    const name = trace.run.runId + '.html';
    keep.add(name);
    atomicWrite(join(runsDir, name), renderRunHtml(trace, { backHref: '../index.html' }));
  }
  for (const name of readdirSync(runsDir)) if (!keep.has(name)) rmSync(join(runsDir, name), { force: true });
  atomicWrite(join(outDir, 'index.html'), renderIndexHtml({
    repos, generatedAt: now, traces, control: state.getControl(), frozen,
    holds: (['codex', 'claude'] as const).flatMap((provider) => {
      const hold = state.providerHold(provider);
      return hold ? [{ provider, until: hold.until }] : [];
    }),
    refusals: state.listEvents({ runless: true })
      .filter((event) => event.type === 'gate.decided' && event.data.verdict === 'refused' && repos.has(event.repoId ?? 0)),
  }));
  return { runs: traces.length };
}
