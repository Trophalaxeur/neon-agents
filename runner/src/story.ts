// Stories of an approved lot, pure part: branch names and the texts Neon writes for one story (pull request,
// squash commit, decision, journal entry). Issue and model texts are redacted and defused before they are quoted.
import type { AppsResult } from './apps/protocol.js';
import type { ChangeStat } from './candidate.js';
import { integrationBranch, type MergeRequest, type PullDraft } from './github.js';
import { block, line } from './lot.js';
import type { CheckResult, LookVerdict, QaVerdict, StoryOutcome } from './graphs/story.js';
import type { Decision, Lot, LotStory, NeonEvent, Question, Run } from './state.js';
import { noReport } from './test-report.js';
import { findings } from './voices.js';

/** Longest answer Neon takes from a comment; the journal keeps it whole. */
export const maxAnswer = 4000;

/** `ordinal` counts the pull requests of the story: a second one never reuses the branch of the first. */
export function storyBranch(lot: string, version: number, key: string, ordinal: number): string {
  return 'neon/' + lot + '/v' + version + '-' + key.toLowerCase() + (ordinal > 1 ? '-' + ordinal : '');
}

/** Web address of a repository, for the links in comments. */
export function repoUrl(repo: { owner: string; name: string }): string {
  return 'https://github.com/' + repo.owner + '/' + repo.name;
}

/** Nobody reads forty hexadecimal digits: a commit is shown by its first seven, as a link. */
export function commitLink(url: string, sha: string): string {
  return '[`' + sha.slice(0, 7) + '`](' + url + '/commit/' + sha + ')';
}

export function lotLabel(lot: Pick<Lot, 'lot' | 'version'>): string {
  return lot.lot + '@v' + lot.version;
}

/** No SHA in the body: the head moves when the integration branch does, the comments on the steering issue follow it. */
export function storyPull(run: Run, lot: Lot, story: LotStory): PullDraft {
  return {
    head: run.branch, base: run.baseRef, marker: '<!-- neon:pull:' + run.branch + ' -->',
    title: story.key + ': ' + story.title,
    body: [
      'Story ' + story.key + ' of lot `' + lotLabel(lot) + '`: #' + story.issue + (story.issue === lot.steeringIssue ? '.' : ', steered by #' + lot.steeringIssue + '.'),
      ...(story.criteria.length ? ['', ...story.criteria.map((item) => '- ' + item)] : []),
      '', 'The project checks passed on the head commit. What they checked, what changed and what each agent says about it is on #' + lot.steeringIssue + '.',
      '', 'Neon merges it, or waits for you during calibration. To have something changed first, comment `/neon change <text>` here.',
    ].join('\n'),
  };
}

/** The issue closes when this commit reaches the default branch, by the promotion. */
export function storyMerge(run: Run, lot: Lot, story: LotStory): MergeRequest {
  return {
    number: run.prNumber!, headSha: run.verifiedSha!, title: story.key + ': ' + story.title + ' (#' + run.prNumber + ')',
    message: 'Lot: ' + lotLabel(lot) + '\nVerified: ' + run.verifiedSha + '\nRun: ' + run.runId + '\n\nCloses #' + story.issue,
  };
}

/** What an answer to `D<n>` does; `rework` is the guidance that sends the story back to dev. */
export const decisionOptions: Record<string, { effect: string; rework?: string }> = {
  keep: { effect: 'merge the change as it is.' },
  simplify: { effect: 'send it back for the smaller option.', rework: 'Take the smaller option.' },
  fix: { effect: 'send it back to have this corrected.', rework: 'Correct what the review found.' },
};

export function reviewDecision(story: LotStory, review: NonNullable<Extract<StoryOutcome, { kind: 'candidate' }>['review']>): string {
  return story.key + ' is larger than its need according to the proportionality review: ' + line(review.reason, 600)
    + (review.alternative ? ' Smaller option: ' + line(review.alternative, 600) : '');
}

/** `corrected`: these concerns, or others, already sent the change back once. */
function concernsDecision(story: LotStory, by: string, notes: string, corrected: boolean): string {
  return [
    story.key + (corrected ? ' was corrected once and ' + by + ' still has concerns:' : ' has concerns from ' + by + ', and no correction is left:'),
    '', ...findings(notes).slice(0, 10).map((item) => '- ' + line(item, 600)),
  ].join('\n');
}

export function qualityDecision(story: LotStory, { verdict, notes }: QaVerdict, corrected: boolean): string {
  if (verdict === 'not_run') return story.key + ' has no quality review: ' + line(notes, 600) + ' No agent compared the change with its criteria.';
  return concernsDecision(story, 'the quality review', notes, corrected);
}

export function lookDecision(story: LotStory, { verdict, notes }: LookVerdict, corrected: boolean): string {
  if (verdict === 'not_run') return story.key + ' was not tried in a browser: ' + line(notes, 600) + ' No agent saw the application work with this change.';
  return concernsDecision(story, 'the look at the application', notes, corrected);
}

/** `standIn` names the agent that answers in an autonomous project. */
export function decisionBody(decision: Decision, standIn?: string): string {
  return [
    decision.decisionId + ' · ' + decision.text, '',
    ...(standIn ? [standIn + ' decides in a few minutes, or leaves it to you if it is critical. To decide yourself before that:', ''] : []),
    ...decision.options.map((option) => '- `/neon answer ' + decision.decisionId + ' ' + option + '`: ' + decisionOptions[option]!.effect),
    '- `/neon change <text>`: send it back with your own guidance.', '',
    'The pull request stays open and is not merged ' + (standIn ? 'before that.' : 'until you answer.'),
  ].join('\n');
}

/** What the maintainer reads back after `/neon change`; `dev` names the agent who takes it. */
export function changeReply(run: Run, dev: string): string {
  const { key } = run.story!;
  if (run.recovery) return 'Noted. ' + key + ' is blocked: it starts again by itself in a minute, with this change.';
  if (run.status === 'blocked') return 'Noted. ' + key + ' is blocked: reply `/neon resume` on #' + run.issueNumber + ' and it goes on with this change.';
  return key + ' goes back to ' + dev + ' with this change' + (run.prNumber ? '.' : ' once its current pass is over.')
    + ' The checks and the quality review then run again, and Neon posts the result on #' + run.issueNumber + '.'
    + (run.prNumber ? ' Do not merge pull request #' + run.prNumber + ' before that.' : '');
}

/** What the graph outcome does not hold and the result comment tells; saved with it. */
export interface StoryReport {
  /** The story's own change, without what the integration branch brought. */
  changed: ChangeStat[];
  /** npm packages it adds, or brings to another version: `d3 7.9.0 (ISC)`. */
  packages?: string[];
  /** The integration branch moved: only the checks ran again, on the merged result. */
  rechecked: boolean;
  /** Stories the maintainer merges first, from the project contract. */
  calibration: number;
}

const maxListedFiles = 12;

function sentBack(notes: string): string {
  return line(findings(notes).join(' · '), 1000);
}

function verdictOf({ passed, blocking, note }: CheckResult): string {
  const details = [...(note ? [line(note, 600)] : []), ...(blocking ? [] : ['not blocking'])];
  return (passed ? 'passed' : 'failed') + (details.length ? ' (' + details.join(', ') + ')' : '');
}

/** The comment that says a story is ready: what was checked, what changed, what each agent says, what comes next. */
export function resultBody(facts: {
  run: Run; story: LotStory; url: string; outcome: Extract<StoryOutcome, { kind: 'candidate' }>; report?: StoryReport;
  changes: string[]; voices: string[]; next: string; alone?: boolean;
}): string {
  const { run, story, url, outcome, report, changes, voices, next, alone } = facts;
  const corrections = Math.max(0, outcome.cycles - 1);
  const changed = report?.changed ?? [];
  const more = changed.length - maxListedFiles;
  return [
    '**' + story.key + ' · ' + line(story.title, 200) + '**: the checks passed, pull request #' + run.prNumber + ' is ready (commit ' + commitLink(url, run.verifiedSha!) + ').', '',
    ...(report?.rechecked ? ['- **Why again**: `' + integrationBranch + '` moved, so the checks ran on the change merged with it.'] : []),
    '- **Checks**: ' + outcome.checks.map((check) => line(check.name, 60) + ' ' + verdictOf(check)).join(', ')
      + (corrections ? ', after ' + corrections + (corrections > 1 ? ' corrections' : ' correction') : '') + '.',
    ...(changed.length ? ['- **Changed**: ' + changed.length + (changed.length > 1 ? ' files' : ' file') + ', '
      + changed.slice(0, maxListedFiles).map((item) => '`' + line(item.path, 200).replaceAll('`', "'") + '` (' + item.lines + (item.lines === 1 ? ' line)' : ' lines)')).join(', ')
      + (more > 0 ? ' and ' + more + ' more' : '') + '.'] : []),
    ...(report?.packages ? ['- **New packages**: ' + report.packages.map((item) => line(item, 100)).join(', ') + '.'] : []),
    ...(outcome.qaRework ? ['- **Sent back once by the quality review**: ' + sentBack(outcome.qaRework)] : []),
    ...(outcome.lookRework ? ['- **Sent back once by the look at the application**: ' + sentBack(outcome.lookRework)] : []),
    ...(changes.length ? ['- **' + (alone ? 'Asked for' : 'You asked for') + '**: ' + changes.map((text) => line(text, 300)).join(' · ')] : []),
    ...voices, '',
    '**Next**: ' + next,
  ].join('\n');
}

/** The last lines of a log, enough to see what failed. */
export function logEnd(log: string): string {
  return log.trim().split('\n').slice(-30).join('\n').slice(-3000);
}

/** The end of the log of each failed check, folded. */
export function failedChecks(failed: { name: string; log: string }[]): string[] {
  return failed.flatMap(({ name, log }) => log.trim() ? [
    '', '<details><summary>End of the ' + line(name, 60) + ' log</summary>', '',
    '```text', block(logEnd(log), 3000).replaceAll('```', "'''"), '```', '', '</details>',
  ] : ['', 'The ' + line(name, 60) + ' check failed and wrote nothing.']);
}

/** What became of the base branch in the test environment, after a promotion. */
export interface Deployment {
  url: string;
  result: AppsResult;
}

export function onlineLines(deployment: Deployment | undefined): string[] {
  if (!deployment) return [];
  const { url, result } = deployment;
  if (result.outcome === 'online') return ['**Online**: the application runs at ' + url + '.', ''];
  return [
    '**Not online**: ' + (result.outcome === 'refused' ? 'this version does not work in the test environment. ' : 'the test environment could not take this version. ')
      + line(result.reason, 600) + (result.still ? ' The version before still runs at ' + url + ', with its data.' : ' Nothing runs at ' + url + '.'),
    ...failedChecks(result.log ? [{ name: 'application', log: result.log }] : []), '',
  ];
}

/** For the subject of the mail that ends a request. */
export function notOnline(deployment: Deployment | undefined): string {
  return deployment && deployment.result.outcome !== 'online' ? ', but not online' : '';
}

/** The maintainer merged the former version: what the dev agent was changing is not in it. */
export function mergedEarlyBody(run: Run): string {
  return 'Pull request #' + run.prNumber + ' was merged before the new version of ' + run.story!.key
    + ' was ready. The last change asked for is not in `' + integrationBranch + '`: open an issue for it.';
}

export function journalPath(run: Run): string {
  const story = run.story!;
  return '.neon/journal/' + story.lot + '/v' + story.version + '-' + story.key.toLowerCase() + '.md';
}

export interface StoryRecord {
  run: Run;
  lot: Lot;
  story: LotStory;
  /** Outcomes that ended with a candidate, oldest first; the last one is about the merged SHA. */
  candidates: Extract<StoryOutcome, { kind: 'candidate' }>[];
  questions: Question[];
  decisions: Decision[];
  changes: string[];
  hypotheses: NeonEvent[];
  /** The project is autonomous: the `user` role may be the one who asked. */
  alone?: boolean;
}

/** What the last quality review of a story leaves to the maintainer: nobody in the team can check it. */
export function leftToCheck(candidates: StoryRecord['candidates']): string[] {
  return candidates.findLast((item) => item.qa.length)?.qa.at(-1)?.manual ?? [];
}

/** What the maintainer has to correct in the contract: a check that does not say which tests ran. */
export function leftToCorrect(candidates: StoryRecord['candidates']): string[] {
  return (candidates.at(-1)?.checks ?? []).filter(({ blocking, note }) => blocking && note === noReport)
    .map(({ name }) => 'The ' + name + ' check wrote no report of its tests, so nobody knows which ones ran: correct its `report` in `.neon/config.json`.');
}

/** What a reader of the branch needs to understand the story later; the full trace stays on the Neon host. */
export function journalEntry(record: StoryRecord): string {
  const { run, lot, story, candidates, questions, decisions, changes, hypotheses, alone } = record;
  const last = candidates.at(-1);
  const review = candidates.findLast((item) => item.review)?.review;
  const reviewed = candidates.findLast((item) => item.qa.length);
  const qa = reviewed?.qa.at(-1);
  const looked = candidates.findLast((item) => item.look);
  const section = (title: string, items: string[]) => items.length ? ['', '## ' + title, '', ...items.map((item) => '- ' + item)] : [];
  return [
    '# ' + story.key + ' · ' + story.title, '',
    '| Item | Value |', '|---|---|',
    '| Lot | `' + lotLabel(lot) + '`, steering issue #' + lot.steeringIssue + ' |',
    '| Story issue | #' + story.issue + ' |',
    '| Pull request | #' + run.prNumber + ', merged by ' + (run.mergedBy === 'neon' ? 'Neon' : 'the maintainer') + ' |',
    '| Verified commit | `' + run.verifiedSha + '` |',
    '| Merge commit | `' + run.mergeSha + '` |',
    '| Run | `' + run.runId + '` |',
    ...section('Criteria', story.criteria),
    ...section('Checks', (last?.checks ?? []).map((check) => check.name + ': ' + verdictOf(check))),
    ...section('Quality review', [
      ...(reviewed?.qaRework ? ['Sent back once: ' + sentBack(reviewed.qaRework)] : []),
      ...(qa ? [(qa.verdict === 'not_run' ? 'did not run' : qa.verdict) + (qa.notes ? ': ' + line(qa.notes, 1000) : '')] : []),
    ]),
    ...section('Look at the application', [
      ...(looked?.lookRework ? ['Sent back once: ' + sentBack(looked.lookRework)] : []),
      ...(looked?.look ? [(looked.look.verdict === 'not_run' ? 'did not run' : looked.look.verdict) + (looked.look.notes ? ': ' + line(looked.look.notes, 1000) : '')] : []),
    ]),
    ...section('To check by hand', [...leftToCheck(candidates), ...leftToCorrect(candidates)].map((item) => line(item, 1000))),
    ...section('Proportionality review', review ? [review.verdict + ': ' + line(review.reason, 1000)] : []),
    ...section('Assumptions', hypotheses.map((event) => line(String(event.data.id) + ' · ' + String(event.data.choice) + ' (' + String(event.data.reason) + ')', 1000))),
    ...section('Answers', questions.filter((item) => item.answer !== undefined)
      .map((item) => line(item.questionId + ' · ' + item.text, 1000) + ' → ' + line(item.answer!, maxAnswer))),
    ...section('Decisions', decisions.filter((item) => item.option !== undefined).map((item) => line(item.decisionId + ' · ' + item.text, 1000) + ' → ' + item.option)),
    ...section(alone ? 'Changes asked for' : 'Changes the maintainer asked for', [...changes.map((text) => line(text, 1000)),
      ...(run.mergedEarly ? ['The pull request was merged before the last change asked for was ready: it is not included.'] : [])]),
    '',
  ].join('\n');
}

/** A story of a lot, over all its versions, and the run that merged it; without one the story was dropped. */
export interface Delivery {
  story: LotStory;
  run?: Run;
  /** What only the maintainer can check. */
  manual: string[];
  /** What the maintainer has to correct in the contract; it is about the project, so several stories say the same. */
  contract?: string[];
}

function delivered({ story, run }: Delivery): string {
  return '- **' + story.key + ' · ' + line(story.title, 200) + '**' + (run ? ' (#' + run.prNumber + ')' : ': dropped, #' + story.issue + ' is closed.');
}

/** What there is to correct in the contract, each thing once. */
export function contractLeft(deliveries: Delivery[]): string[] {
  return [...new Set(deliveries.flatMap(({ contract = [] }) => contract))];
}

function byHand(deliveries: Delivery[]): string[] {
  const items = [
    ...deliveries.flatMap(({ story, manual }) => manual.map((item) => '- **' + story.key + '**: ' + line(item, 1000))),
    ...contractLeft(deliveries).map((item) => '- ' + line(item, 1000)),
  ];
  return items.length ? ['**To check by hand**, because no agent can:', ...items, ''] : [];
}

/** The mail that ends a request, or a lot of a supervised project, says it from its subject. */
export function checksLeft(deliveries: Delivery[]): string {
  const count = deliveries.reduce((total, { manual }) => total + manual.length, contractLeft(deliveries).length);
  return count ? ', with ' + count + (count > 1 ? ' checks' : ' check') + ' left to you' : '';
}

export function lotDoneMail(lot: Lot, deliveries: Delivery[], baseRef: string): string {
  return [
    lotDoneSummary(lot, deliveries), '', ...byHand(deliveries),
    'Move `' + baseRef + '` there with `/neon promote ' + lotLabel(lot) + '` on the issue.',
  ].join('\n');
}

export function lotDoneSummary(lot: Lot, deliveries: Delivery[]): string {
  const merged = deliveries.filter(({ run }) => run).length;
  return 'Lot `' + lotLabel(lot) + '` is done: ' + merged + (merged > 1 ? ' stories are' : ' story is') + ' merged into `' + integrationBranch + '`.';
}

/** `head` is the integration commit that holds the whole lot; `alone`: Neon promotes it by itself. */
export function lotDoneBody(lot: Lot, deliveries: Delivery[], url: string, baseRef: string, head: string, alone = false): string {
  const entry = (item: Delivery) => delivered(item) + (item.run
    ? ', merged by ' + (item.run.mergedBy === 'neon' ? 'Neon' : 'you') + ' as ' + commitLink(url, item.run.mergeSha!)
      + '. [Journal](' + url + '/blob/' + head + '/' + journalPath(item.run) + '): checks, reviews, assumptions, ' + (alone ? 'requests.' : 'your requests.') : '');
  return [
    lotDoneSummary(lot, deliveries), '', ...deliveries.map(entry), '',
    ...byHand(deliveries),
    ...(lot.later ? ['Not in this lot: ' + lot.later, ''] : []),
    '`' + baseRef + '` does not have it yet: [see what it would receive](' + url + '/compare/' + baseRef + '...' + head + ').', '',
    '**Next**: ' + (alone ? 'nothing to do. Neon moves `' + baseRef + '` to exactly this version.'
      : 'comment `/neon promote ' + lotLabel(lot) + '` here to move `' + baseRef + '` to exactly this version. `/neon start` prepares the next lot.'),
  ].join('\n');
}

/**
 * The last word on a request in an autonomous project, once its lot is on the base branch. `followUp` is the issue
 * that goes on with `later`; `stopped` says why there is none.
 */
export function requestDoneBody(facts: { baseRef: string; lots: { name: string; deliveries: Delivery[] }[]; later?: string; followUp?: number; stopped?: string; deployment?: Deployment }): string {
  const { baseRef, lots, later, followUp, stopped, deployment } = facts;
  const online = onlineLines(deployment);
  if (followUp) return [...online, 'This lot is on `' + baseRef + '`. #' + followUp + ' goes on with what is left of the request: ' + later].join('\n');
  const checks = byHand(lots.flatMap(({ deliveries }) => deliveries));
  return [
    later ? 'Neon stops here. ' + stopped : 'The request is done: every story Neon planned for it is on `' + baseRef + '`, or listed as dropped.', '',
    ...online,
    ...lots.flatMap(({ name, deliveries }) => ['Lot `' + name + '`:', ...deliveries.map(delivered), '']),
    ...checks,
    ...(later ? ['Still to do: ' + later, '', '**Next**: to go on, open an issue that asks for it and comment `/neon start` there.']
      : ['**Next**: ' + (checks.length ? 'do the checks above, then try it.' : 'try it.') + ' To have something changed, open an issue and comment `/neon start` there.']),
  ].join('\n');
}

export interface PromotedStory {
  key: string;
  title: string;
  pr?: number;
  lot: string;
}

/** What `/neon promote` brought to the base branch. */
export function promotedBody(facts: { url: string; baseRef: string; name: string; from: string; to: string; stories: PromotedStory[] }): string {
  const { url, baseRef, name, from, to, stories } = facts;
  return [
    '`' + baseRef + '` now holds ' + name + '. It moved from ' + commitLink(url, from) + ' to ' + commitLink(url, to)
      + ': [see everything it received](' + url + '/compare/' + from + '...' + to + ').',
    ...(stories.length ? ['', ...stories.map((story) => '- **' + story.key + ' · ' + line(story.title, 200) + '** (#' + story.pr + '), lot `' + story.lot + '`')] : []),
  ].join('\n');
}
