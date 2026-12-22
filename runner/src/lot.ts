// Lot preparation, pure part: the gates a planner draft must pass before any GitHub write, the manifest
// `lot@vN` and its hash, and the texts Neon writes on GitHub. Model text is redacted and defused here:
// no mention, no HTML comment that could pass for a Neon marker.
import { createHash } from 'node:crypto';
import { repoPath, type Project } from './config.js';
import type { IssueDraft } from './github.js';
import type { GateDecision } from './guards.js';
import type { StoryDraft } from './outputs.js';
import { redact } from './redact.js';
import { canonical, type Lot, type LotStory } from './state.js';

export const proposedLabel = 'neon:proposed';

export function storyMarker(lot: string, key: string): string {
  return '<!-- neon:lot:' + lot + ':story:' + key + ' -->';
}

function defuse(text: string): string {
  return redact(text).replaceAll('@', '＠').replaceAll('<', '‹').replaceAll('>', '›');
}

function line(text: string, max: number): string {
  return defuse(text).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
}

function block(text: string, max: number): string {
  return defuse(text).replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').trim().slice(0, max);
}

export interface PlanFacts {
  stories: StoryDraft[];
  budgets: Project['budgets'];
  /** Issue numbers the planner was given: the only ones it may reuse or cite. */
  snapshot: number[];
  steering: number;
  /** Whether a repository path exists at the pinned base. */
  pathExists: (path: string) => boolean;
}

function plan(rule: string, verdict: 'allowed' | 'refused', reason: string, extra: Partial<GateDecision> = {}): GateDecision {
  return { gate: 'plan', rule, verdict, reason, ...extra };
}

function cycle(stories: StoryDraft[]): string[] | undefined {
  const deps = new Map(stories.map((story) => [story.key, story.deps]));
  const state = new Map<string, 'open' | 'done'>();
  const path: string[] = [];
  const visit = (key: string): string[] | undefined => {
    if (state.get(key) === 'done') return undefined;
    if (state.get(key) === 'open') return [...path.slice(path.indexOf(key)), key];
    state.set(key, 'open');
    path.push(key);
    for (const dep of deps.get(key) ?? []) {
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    state.set(key, 'done');
    return undefined;
  };
  for (const story of stories) {
    const found = visit(story.key);
    if (found) return found;
  }
  return undefined;
}

function refExists(ref: string, facts: PlanFacts): boolean {
  const issue = /^#([1-9]\d{0,8})$/.exec(ref);
  if (issue) return facts.snapshot.includes(Number(issue[1])) || Number(issue[1]) === facts.steering;
  const path = ref.split('#')[0]!.replace(/\/$/, '');
  return repoPath.safeParse(path).success && facts.pathExists(path);
}

/**
 * Gates of a planner draft, in order; the list stops at the first refusal. Counts come before any check that
 * walks the stories, so a flood is refused on its size, with its count, before anything else.
 */
export function planGates(facts: PlanFacts): GateDecision[] {
  const { stories, budgets } = facts;
  const creates = stories.filter((story) => story.reuse === 0).length;
  const updates = stories.filter((story) => story.reuse > 0 && story.update).length;
  const decisions: GateDecision[] = [];
  const add = (decision: GateDecision) => {
    decisions.push(decision);
    return decision.verdict === 'allowed';
  };
  if (!add(stories.length
    ? plan('non-empty', 'allowed', 'The plan has stories.', { counters: { stories: stories.length } })
    : plan('non-empty', 'refused', 'The planner returned no story.', { counters: { stories: 0 } }))) return decisions;
  if (!add(creates <= budgets.issuesPerLot
    ? plan('issues-per-lot', 'allowed', 'Issue creations within the lot budget.', { limit: budgets.issuesPerLot, counters: { creates } })
    : plan('issues-per-lot', 'refused', 'The plan would create ' + creates + ' issues; a lot may create at most ' + budgets.issuesPerLot + '.',
      { limit: budgets.issuesPerLot, counters: { creates, stories: stories.length } }))) return decisions;
  if (!add(creates + updates <= budgets.targetsPerLot
    ? plan('targets-per-lot', 'allowed', 'Created and updated issues within the lot budget.', { limit: budgets.targetsPerLot, counters: { creates, updates } })
    : plan('targets-per-lot', 'refused', 'The plan would write ' + (creates + updates) + ' issues; a lot may write at most ' + budgets.targetsPerLot + '.',
      { limit: budgets.targetsPerLot, counters: { creates, updates } }))) return decisions;
  const keys = stories.map((story) => story.key);
  const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);
  if (!add(duplicate
    ? plan('unique-keys', 'refused', 'Story key ' + duplicate + ' appears twice.')
    : plan('unique-keys', 'allowed', 'Story keys are unique.'))) return decisions;
  const unknown = stories.flatMap((story) => story.deps.filter((dep) => dep === story.key || !keys.includes(dep)).map((dep) => story.key + '→' + dep));
  if (!add(unknown.length
    ? plan('known-deps', 'refused', 'Dependencies on unknown stories or on themselves: ' + unknown.slice(0, 5).join(', ') + '.')
    : plan('known-deps', 'allowed', 'Every dependency names another story of the lot.'))) return decisions;
  const loop = cycle(stories);
  if (!add(loop
    ? plan('acyclic', 'refused', 'The dependencies form a cycle: ' + loop.join(' → ') + '.')
    : plan('acyclic', 'allowed', 'The dependencies form no cycle.'))) return decisions;
  const reused = stories.filter((story) => story.reuse > 0).map((story) => story.reuse);
  const badReuse = reused.filter((number, index) => !facts.snapshot.includes(number) || reused.indexOf(number) !== index || number === facts.steering);
  if (!add(badReuse.length
    ? plan('known-reuse', 'refused', 'Reused issues must be distinct listed issues: ' + badReuse.slice(0, 5).map((number) => '#' + number).join(', ') + '.')
    : plan('known-reuse', 'allowed', 'Reused issues are distinct listed issues.', { counters: { reused: reused.length } }))) return decisions;
  const missing = stories.flatMap((story) => story.refs.filter((ref) => !refExists(ref, facts)).map((ref) => story.key + ': ' + line(ref, 80)));
  add(missing.length
    ? plan('refs-exist', 'refused', 'References missing at the pinned commit: ' + missing.slice(0, 5).join(', ') + '.', { counters: { missing: missing.length } })
    : plan('refs-exist', 'allowed', 'Every reference exists at the pinned commit.'));
  return decisions;
}

/** Hash of what the maintainer approves: everything but the numbers of issues created later. */
export function lotHash(lot: Pick<Lot, 'lot' | 'route' | 'steeringIssue' | 'stories'>): string {
  const stories = lot.stories.map(({ issue, ...story }) => (story.action === 'create' ? story : { ...story, issue }));
  return createHash('sha256').update(canonical({ lot: lot.lot, route: lot.route, steering: lot.steeringIssue, stories })).digest('hex');
}

interface LotIdentity {
  repoId: number;
  lot: string;
  version: number;
  runId: string;
  createdAt: number;
  steeringIssue: number;
}

function withHash(lot: Omit<Lot, 'hash'>): Lot {
  return { ...lot, hash: lotHash(lot) };
}

export function planLot(identity: LotIdentity, stories: StoryDraft[], later = ''): Lot {
  return withHash({
    ...identity, status: 'proposing', route: 'prepare-backlog', ...(later.trim() ? { later: line(later, 1000) } : {}),
    stories: stories.map((story): LotStory => ({
      key: story.key, title: line(story.title, 200), summary: block(story.summary, 2000),
      criteria: story.criteria.map((item) => line(item, 500)), deps: story.deps, refs: story.refs.map((ref) => line(ref, 300)),
      size: story.size, introduces: story.introduces,
      action: story.reuse === 0 ? 'create' : story.update ? 'update' : 'reuse',
      ...(story.reuse === 0 ? {} : { issue: story.reuse }),
    })),
  });
}

/** A fix or a single story: the steering issue itself is the only item, and no issue is created. */
export function singleLot(identity: LotIdentity, route: 'fix' | 'story', title: string, reason: string, refs: string[]): Lot {
  return withHash({
    ...identity, status: 'proposing', route,
    stories: [{
      key: 'US1', title: line(title, 200), summary: block(reason, 2000), criteria: [], deps: [], refs: refs.map((ref) => line(ref, 300)),
      size: 'S', introduces: [], action: 'steering', issue: identity.steeringIssue,
    }],
  });
}

function storyText(lot: Lot, story: LotStory): string {
  const lines = [story.summary, '', '### Acceptance criteria', ...story.criteria.map((item) => '- [ ] ' + item)];
  if (story.deps.length) lines.push('', 'Depends on: ' + story.deps.join(', ') + '.');
  if (story.refs.length) lines.push('', 'References: ' + story.refs.map((ref) => '`' + ref.replaceAll('`', "'") + '`').join(', ') + '.');
  lines.push('', 'Proposed by Neon in lot `' + lot.lot + '@v' + lot.version + '` (steering issue #' + lot.steeringIssue + ').');
  return lines.join('\n');
}

export function issueDraft(lot: Lot, story: LotStory): IssueDraft {
  return {
    marker: storyMarker(lot.lot, story.key), title: story.key + ' · ' + story.title, labels: [proposedLabel],
    body: storyText(lot, story) + '\n\n' + storyMarker(lot.lot, story.key),
  };
}

/** An updated issue keeps its author's text; Neon's section follows its marker and is replaced on a retry. */
export function updatedBody(lot: Lot, story: LotStory, current: string): string {
  const marker = storyMarker(lot.lot, story.key);
  const at = current.indexOf(marker);
  const original = (at < 0 ? current : current.slice(0, at)).trimEnd();
  return (original ? original + '\n\n' : '') + marker + '\n\n' + storyText(lot, story);
}

export function previewBody(lot: Lot): string {
  const count = (action: LotStory['action']) => lot.stories.filter((story) => story.action === action).length;
  const rows = lot.stories.map((story) => '| ' + story.key + ' | ' + (story.issue ? '#' + story.issue : '—') + ' | ' + story.title.replaceAll('|', '/')
    + ' | ' + story.size + ' | ' + (story.deps.join(', ') || '—') + ' |');
  const summary = lot.route === 'prepare-backlog'
    ? lot.stories.length + ' stories: ' + count('create') + ' created, ' + count('update') + ' updated, ' + count('reuse') + ' reused.'
    : 'A single ' + lot.route + ' on this issue; no issue is created.';
  return [
    'Neon proposes lot `' + lot.lot + '@v' + lot.version + '` (`' + lot.hash.slice(0, 12) + '`). ' + summary, '',
    '| Story | Issue | Title | Size | Depends on |', '|---|---|---|---|---|', ...rows, '',
    ...(lot.later ? ['Not in this lot: ' + lot.later, ''] : []),
    'Approve it with `/neon execute ' + lot.lot + '@v' + lot.version + '`. Nothing starts before that.',
    'Run: `' + lot.runId + '`.',
  ].join('\n');
}
