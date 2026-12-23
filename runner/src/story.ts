// Stories of an approved lot, pure part: branch names and the texts Neon writes for one story (pull request,
// squash commit, decision, journal entry). Issue and model texts are redacted and defused before they are quoted.
import { integrationBranch, type MergeRequest, type PullDraft } from './github.js';
import { line } from './lot.js';
import type { StoryOutcome } from './graphs/story.js';
import type { Decision, Lot, LotStory, NeonEvent, Question, Run } from './state.js';

/** `ordinal` counts the pull requests of the story: a second one never reuses the branch of the first. */
export function storyBranch(lot: string, version: number, key: string, ordinal: number): string {
  return 'neon/' + lot + '/v' + version + '-' + key.toLowerCase() + (ordinal > 1 ? '-' + ordinal : '');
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
      '', 'The project checks passed on the head commit. Neon merges it, or waits for you during calibration.',
      'To have something changed first, comment `/neon change <text>` here.',
      '', 'Run: `' + run.runId + '`.',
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

export const reviewOptions = ['keep', 'simplify'];

export function reviewDecision(story: LotStory, review: NonNullable<Extract<StoryOutcome, { kind: 'candidate' }>['review']>): string {
  return story.key + ' is larger than its need according to the proportionality review: ' + line(review.reason, 600)
    + (review.alternative ? ' Smaller option: ' + line(review.alternative, 600) : '');
}

export function decisionBody(decision: Decision): string {
  return [
    decision.decisionId + ' · ' + decision.text, '',
    '- `/neon answer ' + decision.decisionId + ' keep`: merge the change as it is.',
    '- `/neon answer ' + decision.decisionId + ' simplify`: send it back for the smaller option.',
    '- `/neon change <text>`: send it back with your own guidance.', '',
    'The pull request stays open and is not merged until you answer.',
  ].join('\n');
}

/** What the maintainer reads back after `/neon change`. */
export function changeReply(run: Run): string {
  const { key } = run.story!;
  if (run.status === 'blocked') return 'Noted. ' + key + ' is blocked: reply `/neon resume` on #' + run.issueNumber + ' and it goes on with this change.';
  return key + ' goes back to the dev agent with this change' + (run.prNumber
    ? '. Do not merge pull request #' + run.prNumber + ' until Neon says that the checks passed again.' : ' once its current pass is over.');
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
}

/** What a reader of the branch needs to understand the story later; the full trace stays on the Neon host. */
export function journalEntry(record: StoryRecord): string {
  const { run, lot, story, candidates, questions, decisions, changes, hypotheses } = record;
  const last = candidates.at(-1);
  const review = candidates.findLast((item) => item.review)?.review;
  const qa = candidates.findLast((item) => item.qa.length)?.qa.at(-1);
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
    ...section('Checks', (last?.checks ?? []).map((check) => check.name + ': ' + (check.passed ? 'passed' : 'failed') + (check.blocking ? '' : ' (not blocking)'))),
    ...section('Quality review (advisory)', qa ? [qa.verdict + (qa.notes ? ': ' + line(qa.notes, 1000) : '')] : []),
    ...section('Proportionality review', review ? [review.verdict + ': ' + line(review.reason, 1000)] : []),
    ...section('Assumptions', hypotheses.map((event) => line(String(event.data.id) + ' · ' + String(event.data.choice) + ' (' + String(event.data.reason) + ')', 1000))),
    ...section('Answers', questions.filter((item) => item.answer !== undefined)
      .map((item) => line(item.questionId + ' · ' + item.text, 1000) + ' → ' + line(item.answer!, 1000))),
    ...section('Decisions', decisions.filter((item) => item.option !== undefined).map((item) => line(item.decisionId + ' · ' + item.text, 1000) + ' → ' + item.option)),
    ...section('Changes the maintainer asked for', [...changes.map((text) => line(text, 1000)),
      ...(run.mergedEarly ? ['The pull request was merged before the last change asked for was ready: it is not included.'] : [])]),
    '',
  ].join('\n');
}

/** `head` is the integration commit that holds the whole lot. */
export function lotDoneBody(lot: Lot, runs: Run[], baseRef: string, head: string): string {
  const pull = (story: LotStory) => runs.find((run) => run.story?.key === story.key && run.mergeSha)?.prNumber;
  return [
    'Lot `' + lotLabel(lot) + '` is done: ' + lot.stories.length + (lot.stories.length > 1 ? ' stories are' : ' story is') + ' merged into `' + integrationBranch + '`.', '',
    ...lot.stories.map((story) => '- ' + story.key + ' · ' + story.title + ' (#' + pull(story) + ')'), '',
    ...(lot.later ? ['Not in this lot: ' + lot.later, ''] : []),
    'Once you have checked the result, move `' + baseRef + '` there with `/neon promote ' + head + '`.',
    'Prepare the next lot with `/neon start`.',
  ].join('\n');
}
