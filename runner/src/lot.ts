// Lots, pure part: the gates a planner draft must pass before any GitHub write, the manifest `lot@vN` and its
// hash, the texts Neon writes on GitHub, and the next version read back from edited issues. Model text is
// redacted and defused here: no mention, no HTML comment that could pass for a Neon marker.
import { createHash } from 'node:crypto';
import { citedPath, type Project } from './config.js';
import { renderedBody, type Issue, type IssueDraft } from './github.js';
import type { GateDecision } from './guards.js';
import type { StoryDraft } from './outputs.js';
import { isHumanStop } from './policy.js';
import { redact } from './redact.js';
import { canonical, type Lot, type LotStory } from './state.js';

export const proposedLabel = 'neon:proposed';
export const followUpLabel = 'neon:follow-up';

/** The version keeps a second lot on the same steering issue from adopting the issues of the first one. */
export function storyMarker(lot: string, version: number, key: string): string {
  return '<!-- neon:lot:' + lot + ':v' + version + ':story:' + key + ' -->';
}

/** The marker of a story whatever version wrote it: an amended lot keeps the issues of the version before. */
function anyMarker(lot: string, key: string): RegExp {
  return new RegExp('^<!-- neon:lot:' + lot + ':(?:v\\d+:)?story:' + key + ' -->$', 'm');
}

/** Hash of an issue as the maintainer reads it: line endings, trailing blanks and ticked boxes do not count. */
export function textHash(issue: Pick<Issue, 'title' | 'body'>): string {
  const plain = (text: string) => text.replaceAll('\r\n', '\n').replace(/^(\s*[-*] )\[[xX]\]/gm, '$1[ ]').trimEnd();
  return createHash('sha256').update(canonical({ title: plain(issue.title), body: plain(issue.body) })).digest('hex');
}

function defuse(text: string): string {
  return redact(text).replaceAll('@', '＠').replaceAll('<', '‹').replaceAll('>', '›');
}

export function line(text: string, max: number): string {
  return defuse(text).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
}

/** A reference keeps the exact name of its file, `app/@modal/page.tsx` included: it is only ever shown as code, where `@` calls nobody. */
function cited(ref: string): string {
  return redact(ref).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
}

export function block(text: string, max: number): string {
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

function cycle(stories: Pick<LotStory, 'key' | 'deps'>[]): string[] | undefined {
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
  // What follows `#` is a heading, unless the name of the file holds one.
  return [ref, ref.split('#')[0]!].map((path) => path.replace(/\/$/, ''))
    .some((path) => citedPath.safeParse(path).success && facts.pathExists(path));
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

/** The issues the lot points at as they are now, by number: what is approved is what the maintainer can read. */
export type IssueTexts = ReadonlyMap<number, Pick<Issue, 'title' | 'body'>>;

/** The text the story's issue has once the lot is proposed. */
function proposedText(lot: Omit<Lot, 'hash'>, story: LotStory, texts: IssueTexts): Pick<Issue, 'title' | 'body'> | undefined {
  if (story.action === 'create') {
    const draft = issueDraft(lot, story);
    return { title: draft.title, body: renderedBody(draft.body, draft.marker) };
  }
  const current = texts.get(story.issue!);
  return current && story.action === 'update' ? { ...current, body: updatedBody(lot, story, current.body) } : current;
}

function sealed(lot: Omit<Lot, 'hash'>, texts: IssueTexts): Lot {
  return withHash({ ...lot, stories: lot.stories.map((story) => {
    const text = proposedText(lot, story, texts);
    return text ? { ...story, textHash: textHash(text) } : story;
  }) });
}

/** Marks the stories the project contract keeps for the maintainer. */
function kept(stops: string[], story: LotStory): LotStory {
  return isHumanStop(stops, story) ? { ...story, humanStop: true } : story;
}

export function planLot(identity: LotIdentity, stories: StoryDraft[], later = '', texts: IssueTexts = new Map(), humanStops: string[] = []): Lot {
  return sealed({
    ...identity, status: 'proposing', route: 'prepare-backlog', ...(later.trim() ? { later: line(later, 1000) } : {}),
    stories: stories.map((story): LotStory => kept(humanStops, {
      key: story.key, title: line(story.title, 200), summary: block(story.summary, 2000),
      criteria: story.criteria.map((item) => line(item, 500)), deps: story.deps, refs: story.refs.map(cited),
      size: story.size, introduces: story.introduces,
      action: story.reuse === 0 ? 'create' : story.update ? 'update' : 'reuse',
      ...(story.reuse === 0 ? {} : { issue: story.reuse }),
    })),
  }, texts);
}

/** A fix or a single story: the steering issue itself is the only item, and no issue is created. */
export function singleLot(identity: LotIdentity, route: 'fix' | 'story', title: string, reason: string, refs: string[],
  texts: IssueTexts = new Map(), humanStops: string[] = []): Lot {
  return sealed({
    ...identity, status: 'proposing', route,
    stories: [kept(humanStops, {
      key: 'US1', title: line(title, 200), summary: block(reason, 2000), criteria: [], deps: [], refs: refs.map(cited),
      size: 'S', introduces: [], action: 'steering', issue: identity.steeringIssue,
    })],
  }, texts);
}

const criteriaHeading = '### Acceptance criteria';

function storyText(lot: Omit<Lot, 'hash'>, story: LotStory): string {
  const lines = [story.summary, '', criteriaHeading, ...story.criteria.map((item) => '- [ ] ' + item)];
  if (story.deps.length) lines.push('', 'Depends on: ' + story.deps.join(', ') + '.');
  if (story.refs.length) lines.push('', 'References: ' + story.refs.map((ref) => '`' + ref.replaceAll('`', "'") + '`').join(', ') + '.');
  lines.push('', 'Proposed by Neon in lot `' + lot.lot + '@v' + lot.version + '` (steering issue #' + lot.steeringIssue + ').');
  return lines.join('\n');
}

export function issueDraft(lot: Omit<Lot, 'hash'>, story: LotStory): IssueDraft {
  return {
    marker: storyMarker(lot.lot, lot.version, story.key), title: story.key + ' · ' + story.title, labels: [proposedLabel],
    body: storyText(lot, story),
  };
}

/** An updated issue keeps its author's text; Neon's section follows its marker and is replaced on a retry. */
export function updatedBody(lot: Omit<Lot, 'hash'>, story: LotStory, current: string): string {
  const marker = storyMarker(lot.lot, lot.version, story.key);
  const at = current.indexOf(marker);
  const original = (at < 0 ? current : current.slice(0, at)).trimEnd();
  return (original ? original + '\n\n' : '') + marker + '\n\n' + storyText(lot, story);
}

/** The approved fields of a story read back from its issue; free text the maintainer wrote stays in the summary. */
function readStory(lot: Lot, story: LotStory, issue: Pick<Issue, 'title' | 'body'>): LotStory {
  if (story.action === 'steering') return { ...story, title: line(issue.title, 200) };
  if (story.action === 'reuse') return story;
  const body = issue.body.replaceAll('\r\n', '\n');
  const marker = anyMarker(lot.lot, story.key).exec(body);
  const text = story.action === 'update' && marker ? body.slice(marker.index + marker[0].length) : body.replace(anyMarker(lot.lot, story.key), '');
  const heading = text.indexOf(criteriaHeading);
  const rest = heading < 0 ? '' : text.slice(heading + criteriaHeading.length);
  const deps = /^Depends on: *(.+)$/m.exec(rest)?.[1] ?? '';
  return {
    ...story,
    ...(story.action === 'create' ? { title: line(issue.title.replace(new RegExp('^' + story.key + ' *· *'), ''), 200) } : {}),
    summary: block(heading < 0 ? text : text.slice(0, heading), 2000),
    criteria: [...rest.matchAll(/^[-*] +(?:\[[ xX]\] +)?(.+)$/gm)].map((match) => line(match[1]!, 500)),
    deps: deps.match(/\bUS[1-9]\d{0,3}\b/g) ?? [],
  };
}

function storyDelta(before: LotStory, after: LotStory): string[] {
  const name = after.key + (after.issue ? ' (#' + after.issue + ')' : '');
  const lines: string[] = [];
  if (before.title !== after.title) lines.push(name + ': title is now "' + after.title + '".');
  if (before.summary !== after.summary) lines.push(name + ': the description changed.');
  for (const item of after.criteria) if (!before.criteria.includes(item)) lines.push(name + ': new criterion "' + item + '".');
  for (const item of before.criteria) if (!after.criteria.includes(item)) lines.push(name + ': criterion removed "' + item + '".');
  if (before.deps.join() !== after.deps.join()) lines.push(name + ': depends on ' + (after.deps.join(', ') || 'nothing') + '.');
  return lines.length ? lines : [name + ': the text of the issue changed.'];
}

export type RemoteStories = ReadonlyMap<string, Pick<Issue, 'title' | 'body' | 'state'>>;

/** Stories whose issue no longer reads as it did when the lot was proposed, or was closed. */
export function driftedStories(lot: Lot, remote: RemoteStories): string[] {
  return lot.stories.filter((story) => {
    const issue = remote.get(story.key);
    return !issue || issue.state !== 'open' || story.textHash !== textHash(issue);
  }).map((story) => story.key);
}

/**
 * The next version of a lot from its issues as they are now, for a new approval: edited stories take the text the
 * maintainer wrote, closed ones leave the lot, merged ones are done. Nothing is written on the issues.
 */
export function amendLot(lot: Lot, identity: Pick<LotIdentity, 'version' | 'runId' | 'createdAt'>, remote: RemoteStories,
  merged: ReadonlySet<string> = new Set()): { lot: Lot } | { refused: string } {
  const open = lot.stories.filter((story) => !merged.has(story.key) && remote.get(story.key)?.state === 'open');
  if (!open.length) return { refused: 'Every story issue of the lot is closed or merged: nothing is left to approve.' };
  const drifted = new Set(driftedStories(lot, remote));
  const delta = lot.stories.filter((story) => !merged.has(story.key) && !open.includes(story))
    .map((story) => story.key + ' (#' + story.issue + '): the issue is closed, the story leaves the lot.');
  const stories = open.map((story) => {
    const issue = remote.get(story.key)!;
    const read = drifted.has(story.key) ? readStory(lot, story, issue) : story;
    if (drifted.has(story.key)) delta.push(...storyDelta(story, read));
    return { ...read, deps: read.deps.filter((dep) => !merged.has(dep)), textHash: textHash(issue) };
  });
  const keys = new Set(stories.map((story) => story.key));
  const dropped = new Set(lot.stories.filter((story) => !keys.has(story.key)).map((story) => story.key));
  for (const story of stories) {
    const gone = story.deps.filter((dep) => dropped.has(dep));
    if (gone.length) delta.push(story.key + ' (#' + story.issue + '): no longer waits for ' + gone.join(', ') + '.');
    story.deps = story.deps.filter((dep) => !dropped.has(dep));
    const unknown = story.deps.find((dep) => dep === story.key || !keys.has(dep));
    if (unknown) return { refused: story.key + ' depends on ' + unknown + ', which is not another story of the lot. Fix its "Depends on" line.' };
  }
  const loop = cycle(stories);
  if (loop) return { refused: 'The dependencies form a cycle: ' + loop.join(' → ') + '. Fix the "Depends on" lines.' };
  const { hash: _hash, approval: _approval, ...rest } = lot;
  return { lot: withHash({ ...rest, ...identity, status: 'proposing', stories, delta }) };
}

/** The issue that carries the rest of a request to its next lot; the request itself is quoted, so that no agent reads it as Neon's words. */
export function followUpDraft(lot: Lot, later: string, instruction: { title: string; body: string }): IssueDraft {
  const quoted = [instruction.title, '', ...instruction.body.split(/\r?\n/)].map((text) => ('> ' + defuse(text)).trimEnd());
  return {
    marker: '<!-- neon:follow-up:' + lot.lot + ':v' + lot.version + ' -->', labels: [followUpLabel], title: line('Next lot: ' + later, 120),
    body: ['Neon opened this issue for what `' + lot.lot + '@v' + lot.version + '` (#' + lot.steeringIssue + ') left out of the request.', '',
      '### Still to do', '', block(later, 2000), '', '### The request, word for word', '', ...quoted].join('\n'),
  };
}

/** Why a story is there, what it rests on and what it is judged on; `told` when an agent says why below. */
function storyReason(story: LotStory, told: boolean): string[] {
  const summary = line(story.summary, 400);
  const sources = story.refs.map((ref) => /^#\d+$/.test(ref) ? ref : '`' + ref.replaceAll('`', "'") + '`').join(', ');
  const parts = [told ? '' : summary.length < story.summary.length ? summary + '…' : summary, sources ? 'Sources: ' + sources + '.' : ''].filter(Boolean);
  const criteria = story.criteria.map((item) => '  - ' + line(item, 500));
  return parts.length || criteria.length ? ['- **' + story.key + '** · ' + (parts.join(' ') || 'Accepted when:'), ...criteria] : [];
}

/**
 * `voices`: what the agents that prepared the lot say. The reason of a single story is the one of the triage.
 * `answers`: what the maintainer settled meanwhile; dev gets them with the stories, so they are part of what is approved.
 * `unattended`: whether an autonomous project starts the lot by itself.
 */
export function previewBody(lot: Lot, voices: string[] = [], answers: { questionId: string; question: string; answer: string }[] = [], unattended?: GateDecision): string {
  const count = (action: LotStory['action']) => lot.stories.filter((story) => story.action === action).length;
  const rows = lot.stories.map((story) => '| ' + story.key + ' | ' + (story.issue ? '#' + story.issue : '—') + ' | ' + story.title.replaceAll('|', '/')
    + ' | ' + story.size + ' | ' + (story.deps.join(', ') || '—') + ' |');
  const summary = lot.delta ? (lot.stories.length > 1 ? lot.stories.length + ' stories, as their issues read now.' : '1 story, as its issue reads now.')
    : lot.route === 'prepare-backlog'
    ? lot.stories.length + ' stories: ' + count('create') + ' created, ' + count('update') + ' updated, ' + count('reuse') + ' reused.'
    : 'A single ' + lot.route + ' on this issue; no issue is created.';
  return [
    ...(lot.delta ? ['The issues of `' + lot.lot + '@v' + (lot.version - 1) + '` changed since it was proposed: Neon starts nothing more from it.', ''] : []),
    'Neon proposes lot `' + lot.lot + '@v' + lot.version + '`. ' + summary, '',
    '| Story | Issue | Title | Size | Depends on |', '|---|---|---|---|---|', ...rows, '',
    ...lot.stories.flatMap((story) => storyReason(story, lot.route !== 'prepare-backlog' && voices.length > 0)), '',
    ...(answers.length ? [unattended ? 'Answered so far:' : 'You answered:', ...answers.map((item) => '- **' + item.questionId + '** · ' + line(item.question, 500) + ' → ' + line(item.answer, 1000)), ''] : []),
    ...(voices.length ? [...voices, ''] : []),
    ...(lot.delta?.length ? ['Changes since `v' + (lot.version - 1) + '`:', ...lot.delta.map((item) => '- ' + item), ''] : []),
    ...(lot.later ? ['Not in this lot: ' + lot.later, ''] : []),
    ...(unattended?.verdict === 'allowed' ? [
      '**Next**: nothing to do. Neon starts it in about a minute: each story becomes one pull request into `neon/integration`, with the project checks and a quality review.',
      'To change a story, edit its issue: Neon proposes the new version and goes on with it. To drop one, close its issue; to stop everything, close this one.',
    ] : [
      ...(unattended ? ['**This lot needs you**: ' + unattended.reason, ''] : []),
      '**Next**: comment `/neon execute ' + lot.lot + '@v' + lot.version + '` here to approve it. Nothing starts before that. Each story then becomes one pull request into `neon/integration`, with the project checks and a quality review.',
      'To change a story, edit its issue, then post the same command: Neon proposes the new version instead of starting.',
    ]),
  ].join('\n');
}
