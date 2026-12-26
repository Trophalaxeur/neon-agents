// Self-contained HTML report of one run: opens from a file, no script, no external resource. Every
// value is escaped; the projection is already redacted. Role colours are a cue only: each state keeps
// a readable label.
import { escapeHtml } from '../redact.js';
import type { RunTrace, Segment } from './projection.js';

const roleClass: Record<string, string> = { dev: 'dev', verifier: 'verifier', controller: 'controller', maintainer: 'maintainer' };

export function duration(ms: number | undefined): string {
  if (ms === undefined) return '—';
  if (ms < 1000) return ms + ' ms';
  const seconds = Math.round(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours) return hours + ' h ' + minutes + ' min';
  if (minutes) return minutes + ' min ' + rest + ' s';
  return rest + ' s';
}

export function time(ms: number | undefined): string {
  return ms === undefined ? '—' : new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

export function e(value: unknown): string {
  return escapeHtml(value === undefined || value === null ? '—' : String(value));
}

export function badge(label: string, tone: string): string {
  return '<span class="badge ' + escapeHtml(tone) + '">' + escapeHtml(label) + '</span>';
}

export function tone(state: string | undefined): string {
  if (!state) return 'neutral';
  if (['allowed', 'applied', 'verified', 'candidate', 'pr_open', 'closed', 'passed', 'output', 'plan', 'single'].includes(state)) return 'ok';
  if (['refused', 'blocked', 'checks_failed', 'candidate_refused'].includes(state)) return 'bad';
  if (['uncertain', 'deferred', 'interrupted', 'retry', 'quota', 'waiting_input', 'waiting_quota', 'needs_input', 'waiting_approval',
    'invalid_output'].includes(state)) return 'warn';
  return 'neutral';
}

function segmentLabel(segment: Segment): string {
  switch (segment.kind) {
    case 'attempt': return (segment.stepId ?? 'step') + ' attempt' + (segment.outcome ? ' → ' + segment.outcome : ' (running)');
    case 'wait': return 'waiting: ' + (segment.reason ?? 'unknown');
    case 'publish': return 'publication by the controller';
    default: return 'queued' + (segment.reason ? ' after ' + segment.reason : '');
  }
}

function segmentRole(segment: Segment): string {
  if (segment.kind === 'attempt') return segment.role ?? 'dev';
  if (segment.kind === 'wait' && (segment.reason === 'question' || segment.reason === 'merge')) return 'maintainer';
  return 'controller';
}

export const style = `
:root { color-scheme: light dark; --bg: #fbfbfa; --fg: #1d1f21; --muted: #5d6166; --line: #d9dbde; --card: #ffffff;
  --dev: #2f6fdb; --verifier: #0f8a7e; --controller: #8a5a00; --maintainer: #7a3fc2;
  --ok: #1f7a3a; --bad: #b42318; --warn: #9a6700; --neutral: #5d6166; }
@media (prefers-color-scheme: dark) { :root { --bg: #16181b; --fg: #e8e9ea; --muted: #a2a6ab; --line: #34383d; --card: #1e2125;
  --dev: #7aa7f5; --verifier: #4cc3b5; --controller: #e0a84a; --maintainer: #b58cf0;
  --ok: #5cc77d; --bad: #f2796f; --warn: #e3b341; --neutral: #a2a6ab; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 1100px; padding: 24px; background: var(--bg); color: var(--fg);
  font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 32px 0 8px; border-bottom: 1px solid var(--line); padding-bottom: 4px; }
code, .mono { font-family: ui-monospace, "SFMono-Regular", Menlo, monospace; font-size: 12.5px; }
.muted { color: var(--muted); }
table { width: 100%; border-collapse: collapse; } th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; color: var(--muted); font-size: 12.5px; } td.num { text-align: right; white-space: nowrap; }
.badge { display: inline-block; padding: 0 6px; border-radius: 4px; border: 1px solid currentColor; font-size: 12px; white-space: nowrap; }
.badge.ok { color: var(--ok); } .badge.bad { color: var(--bad); } .badge.warn { color: var(--warn); } .badge.neutral { color: var(--neutral); }
.role { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.role::before { content: ""; width: 10px; height: 10px; border-radius: 2px; background: var(--role, var(--neutral)); }
.role.dev { --role: var(--dev); } .role.verifier { --role: var(--verifier); } .role.controller { --role: var(--controller); } .role.maintainer { --role: var(--maintainer); }
.bar { height: 8px; border-radius: 2px; background: var(--role, var(--neutral)); min-width: 2px; }
.bar.dev { --role: var(--dev); } .bar.verifier { --role: var(--verifier); } .bar.controller { --role: var(--controller); } .bar.maintainer { --role: var(--maintainer); }
.bar.wait { opacity: .45; }
.path { display: flex; gap: 8px; flex-wrap: wrap; } .path li { list-style: none; border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; background: var(--card); }
.path { padding: 0; margin: 8px 0; }
.cards { display: grid; gap: 12px; } .card { border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; background: var(--card); }
.card:target { outline: 2px solid var(--dev); }
.card h3 { margin: 0 0 6px; font-size: 14px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; } dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
.metrics { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; }
.metric { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; background: var(--card); }
.metric b { display: block; font-size: 18px; font-variant-numeric: tabular-nums; }
details summary { cursor: pointer; color: var(--muted); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
`;

export function renderRunHtml(trace: RunTrace, options: { backHref?: string } = {}): string {
  const { run } = trace;
  const longest = Math.max(1, ...trace.timeline.map((segment) => segment.durationMs));
  const cardId = (attemptId: string | undefined) => 'step-' + escapeHtml(attemptId ?? '');

  const path = trace.path.planned.map((stepId) => {
    const engaged = trace.path.engaged.find((step) => step.stepId === stepId);
    const skipped = trace.path.skipped.find((step) => step.stepId === stepId);
    const current = run.stage === stepId && !['closed', 'blocked', 'pr_open'].includes(run.status);
    const state = skipped ? badge('skipped', 'neutral') + ' <span class="muted">' + e(skipped.reason) + '</span>'
      : current ? badge('current', 'warn') : engaged ? badge(engaged.attempts + ' attempt(s)', 'ok')
      : (stepId === 'publish' && trace.lineage.verifiedSha) || (stepId === 'merge' && trace.lineage.mergeSha) ? badge('done', 'ok') : badge('not reached', 'neutral');
    return '<li><b>' + e(stepId) + '</b> ' + state + '</li>';
  }).join('');

  const timeline = trace.timeline.map((segment) => {
    const role = segmentRole(segment);
    const link = segment.attemptId ? '<a href="#' + cardId(segment.attemptId) + '">' + e(segmentLabel(segment)) + '</a>' : e(segmentLabel(segment));
    const width = Math.max(1, Math.round((segment.durationMs / longest) * 100));
    return '<tr><td class="mono">' + e(time(segment.start)) + '</td>'
      + '<td><span class="role ' + (roleClass[role] ?? '') + '">' + e(role) + (segment.provider ? ' · ' + e(segment.provider) : '') + '</span></td>'
      + '<td class="num">' + e(duration(segment.durationMs)) + (segment.ongoing ? ' <span class="muted">(so far)</span>' : '') + '</td>'
      + '<td>' + link + '</td>'
      + '<td style="width:22%"><div class="bar ' + (roleClass[role] ?? '') + (segment.kind === 'wait' || segment.kind === 'queue' ? ' wait' : '')
      + '" style="width:' + width + '%" title="' + e(duration(segment.durationMs)) + '"></div></td></tr>';
  }).join('');

  const cards = trace.steps.map((step) => '<article class="card" id="' + cardId(step.attemptId) + '">'
    + '<h3><span class="role ' + (roleClass[step.role] ?? '') + '">' + e(step.role) + ' · ' + e(step.persona) + '</span>'
    + badge(step.outcome ?? 'running', tone(step.outcome)) + (step.partial ? badge('partial duration', 'warn') : '') + '</h3>'
    + '<dl><dt>Step</dt><dd>' + e(step.stepId) + ' <span class="muted mono">' + e(step.attemptId) + '</span></dd>'
    + '<dt>Role version</dt><dd>' + e(step.roleVersion) + '</dd>'
    + '<dt>Provider / model</dt><dd>' + (step.provider ? e(step.provider) + ' · ' + e(step.model) + ' · effort ' + e(step.effort)
      + (step.routeRule ? ' <span class="muted">(rule ' + e(step.routeRule) + ')</span>' : '') : 'not applicable (deterministic step)') + '</dd>'
    + '<dt>Started</dt><dd class="mono">' + e(time(step.startedAt)) + '</dd>'
    + '<dt>Duration</dt><dd>' + e(duration(step.durationMs)) + '</dd>'
    + '<dt>Usage</dt><dd>' + e(step.usage) + '</dd>'
    + '<dt>Inputs</dt><dd>' + (step.inputs.map((input) => e(input.type) + ' <code>' + e(input.ref) + '</code>' + (input.from ? ' from ' + e(input.from) : '')).join(', ') || '—') + '</dd>'
    + '<dt>Artifacts</dt><dd>' + (step.artifacts.map((artifact) => '<div><code>' + e(artifact.schema) + '</code> <span class="muted mono">'
      + e(artifact.contentHash.slice(0, 12)) + '</span><br>' + e(artifact.summary) + '</div>').join('') || '—') + '</dd>'
    + '<dt>Decision</dt><dd>' + (step.decisions.map((decision) => '<b>' + e(decision.decision) + '</b>' + (decision.reason ? ': ' + e(decision.reason) : '')).join('<br>') || '—') + '</dd>'
    + '</dl></article>').join('');

  const gates = trace.gates.map((event) => '<tr><td class="mono">' + e(time(event.at)) + '</td><td>' + e(event.data.gate) + '</td>'
    + '<td><code>' + e(event.data.rule) + '</code></td><td>' + badge(String(event.data.verdict), tone(String(event.data.verdict))) + '</td>'
    + '<td>' + e(event.data.reason) + (event.data.limit !== undefined ? ' <span class="muted">(limit ' + e(event.data.limit) + ')</span>' : '')
    + (event.data.counters ? ' <span class="muted mono">' + e(JSON.stringify(event.data.counters)) + '</span>' : '') + '</td>'
    + '<td>' + e(event.data.target) + '</td><td>' + e(event.actor) + '</td></tr>').join('');

  const effects = trace.effects.map((effect) => '<tr><td><code>' + e(effect.actionKey) + '</code></td><td>' + e(effect.type) + '</td>'
    + '<td>' + e(effect.target) + '</td><td>' + badge(effect.status, tone(effect.status)) + '</td><td>' + e(effect.remoteId) + '</td>'
    + '<td>' + effect.history.map((item) => e(item.state) + ' <span class="muted mono">' + e(time(item.at).slice(11)) + '</span>').join(' → ') + '</td></tr>').join('');

  const questions = trace.questions.map((question) => '<tr><td><b>' + e(question.questionId) + '</b></td><td>' + e(question.text) + '</td>'
    + '<td>' + e(question.answer) + '</td><td class="mono">' + e(time(question.publishedAt)) + '</td><td class="mono">' + e(time(question.answeredAt)) + '</td></tr>').join('');

  const metric = (label: string, value: string) => '<div class="metric"><span class="muted">' + e(label) + '</span><b>' + e(value) + '</b></div>';
  const waits = Object.entries(trace.metrics.waitMs).map(([reason, ms]) => metric('Waiting: ' + reason, duration(ms))).join('');
  const lineage = trace.lineage;

  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>Neon run ' + e(run.runId.slice(0, 8)) + ' · issue #' + e(run.issueNumber) + '</title><style>' + style + '</style></head><body>'
    + (options.backHref ? '<p><a href="' + e(options.backHref) + '">← All runs</a></p>' : '')
    + '<header><h1>Issue #' + e(run.issueNumber) + ' · ' + e(run.title) + '</h1>'
    + '<p class="muted">Run <code>' + e(run.runId) + '</code> · profile ' + e(run.profile) + ' · ' + badge(run.status, tone(run.status))
    + ' · generated ' + e(trace.generatedAt) + ' from the local journal (no GitHub or model call)</p></header>'
    + '<section><h2>Path</h2><ul class="path">' + path + '</ul><p>Current: stage <b>' + e(trace.path.current.stage) + '</b>, status '
    + badge(trace.path.current.status, tone(trace.path.current.status)) + (trace.path.current.blocker ? ' · ' + e(trace.path.current.blocker) : '') + '</p></section>'
    + '<section><h2>Measures</h2><div class="metrics">' + metric('Active time', duration(trace.metrics.activeMs)) + metric('Queued', duration(trace.metrics.queueMs))
    + metric('Publication', duration(trace.metrics.publishMs)) + waits + metric('Attempts', String(trace.metrics.attempts))
    + metric('Retries', String(trace.metrics.retries)) + metric('Corrections', String(trace.metrics.corrections)) + metric('Fallbacks', String(trace.metrics.fallbacks))
    + metric('Refusals', String(trace.metrics.refusals)) + metric('Tokens / quota', trace.metrics.usage) + '</div></section>'
    + '<section><h2>Timeline by role</h2><table><thead><tr><th>Start (UTC)</th><th>Role</th><th>Duration</th><th>What</th><th>Relative length</th></tr></thead><tbody>'
    + (timeline || '<tr><td colspan="5" class="muted">No segment yet.</td></tr>') + '</tbody></table></section>'
    + '<section><h2>Step cards</h2><div class="cards">' + (cards || '<p class="muted">No attempt yet.</p>') + '</div></section>'
    + '<section><h2>Gates</h2><table><thead><tr><th>At</th><th>Gate</th><th>Rule</th><th>Verdict</th><th>Reason and counters</th><th>Target</th><th>Actor</th></tr></thead><tbody>'
    + (gates || '<tr><td colspan="7" class="muted">No gate decision.</td></tr>') + '</tbody></table></section>'
    + '<section><h2>Effects</h2><table><thead><tr><th>Action</th><th>Type</th><th>Target</th><th>Status</th><th>Receipt</th><th>History</th></tr></thead><tbody>'
    + (effects || '<tr><td colspan="6" class="muted">No effect.</td></tr>') + '</tbody></table></section>'
    + (questions ? '<section><h2>Questions and decisions</h2><table><thead><tr><th>ID</th><th>Question</th><th>Answer</th><th>Published</th><th>Answered</th></tr></thead><tbody>'
      + questions + '</tbody></table></section>' : '')
    + (trace.hypotheses.length ? '<section><h2>Hypotheses</h2><table><thead><tr><th>ID</th><th>Choice</th><th>Reason</th><th>Alternatives</th><th>Step</th></tr></thead><tbody>'
      + trace.hypotheses.map((item) => '<tr><td><b>' + e(item.id) + '</b></td><td>' + e(item.choice) + '</td><td>' + e(item.reason) + '</td><td>'
        + e(item.alternatives.join('; ') || '—') + '</td><td><a href="#' + cardId(item.attemptId) + '">card</a></td></tr>').join('')
      + '</tbody></table></section>' : '')
    + '<section><h2>Result and lineage</h2><dl><dt>Issue</dt><dd>#' + e(lineage.issue) + '</dd><dt>Pull request</dt><dd>' + (lineage.pr ? '#' + e(lineage.pr) : '—') + '</dd>'
    + '<dt>Branch</dt><dd><code>' + e(lineage.branch) + '</code> → <code>' + e(lineage.baseRef) + '</code></dd>'
    + '<dt>Base SHA</dt><dd class="mono">' + e(lineage.baseSha) + '</dd><dt>Contract</dt><dd class="mono">' + e(lineage.contract) + '</dd>'
    + '<dt>Candidate SHA</dt><dd class="mono">' + e(lineage.candidateSha) + '</dd><dt>Verified SHA</dt><dd class="mono">' + e(lineage.verifiedSha) + '</dd>'
    + '<dt>Merge SHA</dt><dd class="mono">' + e(lineage.mergeSha) + '</dd>'
    + '<dt>Attempts</dt><dd>' + (lineage.attempts.map((attempt) => '<a href="#' + cardId(attempt.attemptId) + '">' + e(attempt.stepId) + '</a> '
      + e(attempt.provider ?? '') + ' ' + badge(attempt.outcome ?? 'running', tone(attempt.outcome))).join(' → ') || '—') + '</dd></dl></section>'
    + '<section><h2>Journal</h2><details><summary>' + e(trace.events.length) + ' events</summary><table><thead><tr><th>Seq</th><th>At</th><th>Type</th><th>Actor</th><th>Data</th></tr></thead><tbody>'
    + trace.events.map((event) => '<tr><td class="num">' + e(event.seq) + '</td><td class="mono">' + e(time(event.at).slice(11)) + '</td><td><code>' + e(event.type)
      + '</code></td><td>' + e(event.actor) + '</td><td><pre class="mono">' + e(JSON.stringify(event.data)) + '</pre></td></tr>').join('')
    + '</tbody></table></details></section></body></html>\n';
}
