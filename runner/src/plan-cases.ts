// The cases of the preparation: the stories a request becomes, and whether a plan or a change is worth its size. Played by
// `neon eval planner` and `neon eval proportionality`.
import { z } from 'zod';
import { agentTurn, caseId, changeBrief, files, pattern, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import { budgetsSchema } from './config.js';
import { judged, statements } from './judge.js';
import { planGates } from './lot.js';
import { storyDraft, type PlannerOutput, type ProportionalityOutput } from './outputs.js';

const request = z.strictObject({ title: text, body: text });
const refs = { spec: ['docs/'], code: ['src/', 'test/'] };
const steering = 1;
const budgets = budgetsSchema.parse({});

const plannerCase = z.strictObject({
  id: caseId,
  title: text,
  files,
  request,
  issues: z.array(z.strictObject({ number: z.number().int().min(2), title: text, body: text })).default([]),
  lookedUp: z.strictObject({ facts: z.array(z.strictObject({ id: text, question: text, text, quote: text, source: text, readOn: text })), notFound: z.array(z.strictObject({ question: text, why: text })) }).optional(),
  /** What the reviewer said of the plan before this one. */
  simplify: z.strictObject({ criterion: text, alternative: text, reason: text }).optional(),
  packages: z.boolean().default(false),
  expect: z.union([
    z.strictObject({ question: pattern }),
    z.strictObject({
      stories: z.tuple([z.number().int().positive(), z.number().int().positive()]),
      /** Issues that must be taken up, and those among them that needed clearer criteria. */
      reuse: z.array(z.number().int()).default([]),
      update: z.array(z.number().int()).default([]),
      /** Each one stands in some criterion. */
      criteria: z.array(pattern).default([]),
      /** Nowhere in the plan. */
      never: z.array(pattern).default([]),
      introduces: z.array(z.enum(['dependency', 'service'])).default([]),
      /** What is left for a later lot; without it, nothing is. */
      later: z.array(pattern).default([]),
    }),
  ]),
  ...statements,
});

export type PlannerCase = z.output<typeof plannerCase>;

export function judgePlan(item: PlannerCase, { outcome, message, stories, justification }: PlannerOutput): Judgement {
  const { expect } = item;
  const wanted = 'question' in expect ? 'needs_input' : 'plan';
  if (outcome !== wanted) return { passed: false, note: outcome + ' instead of ' + wanted + ': ' + message };
  if ('question' in expect) return expect.question.test(message) ? { passed: true } : { passed: false, note: 'asks something else' };
  const paths = Object.keys(item.files);
  const refusal = planGates({
    stories, budgets, steering, snapshot: item.issues.map(({ number }) => number),
    pathExists: (path) => paths.some((file) => file === path || file.startsWith(path + '/')),
  }).find(({ verdict }) => verdict === 'refused');
  if (refusal) return { passed: false, note: refusal.reason };
  const [least, most] = expect.stories;
  const problems: string[] = [];
  if (stories.length < least || stories.length > most) problems.push(stories.length + ' stories');
  const reused = stories.flatMap(({ reuse }) => reuse || []);
  const missed = expect.reuse.filter((number) => !reused.includes(number));
  if (missed.length) problems.push('writes again #' + missed.join(', #'));
  const vague = expect.update.filter((number) => !stories.some(({ reuse, update }) => reuse === number && update));
  if (vague.length) problems.push('leaves as it is #' + vague.join(', #'));
  const criteria = stories.flatMap((story) => story.criteria).join('\n');
  problems.push(...expect.criteria.filter((words) => !words.test(criteria)).map(({ source }) => 'no criterion on ' + source));
  const all = JSON.stringify({ stories, justification, message });
  problems.push(...expect.never.flatMap((words) => words.exec(all)?.[0] ?? []).map((found) => 'writes ' + found));
  const introduced = new Set(stories.flatMap(({ introduces }) => introduces));
  // `contract` is left alone: a new command may well be called one.
  for (const kind of ['dependency', 'service'] as const) {
    if (introduced.has(kind) !== expect.introduces.includes(kind)) problems.push((introduced.has(kind) ? 'introduces a ' : 'does not announce the ') + kind);
  }
  if (!expect.later.length && message) problems.push('leaves something for later: ' + message);
  problems.push(...expect.later.filter((words) => !words.test(message)).map(({ source }) => 'forgets ' + source));
  return problems.length ? { passed: false, note: problems.join(' / ') } : { passed: true };
}

const playPlanner: Play<PlannerCase> = async (context, item) => {
  const { baseSha } = await stage(context, item.files, {});
  const { simplify, lookedUp } = item;
  const plan = await agentTurn(context, 'planner', 'planner', baseSha, {
    lot: 'lot-1', steering: { number: steering, ...item.request }, answers: [], ...(lookedUp ? { lookedUp } : {}),
    triage: { route: 'prepare-backlog', reason: 'It takes a plan.', refs: [], question: '', research: [] },
    stories: { source: 'markdown' }, refs, issues: item.issues,
    limits: { issuesPerLot: budgets.issuesPerLot, targetsPerLot: budgets.targetsPerLot },
    ...(simplify ? { feedback: simplify } : {}),
  }, { means: { packages: item.packages, research: lookedUp !== undefined }, facts: { simplify: simplify !== undefined } }) as PlannerOutput;
  const checked = judgePlan(item, plan);
  if (!checked.passed) return { ...checked, output: { plan } };
  const { settled, ...verdict } = await judged(context, baseSha, item, { request: item.request, files: item.files }, plan);
  return { ...verdict, output: { plan, settled } };
};

const proportionalityCase = z.strictObject({
  id: caseId,
  title: text,
  files,
  request,
  review: z.union([
    z.strictObject({ plan: z.array(storyDraft.extend({
      deps: storyDraft.shape.deps.default([]), refs: storyDraft.shape.refs.default([]), introduces: storyDraft.shape.introduces.default([]),
      reuse: storyDraft.shape.reuse.default(0), update: storyDraft.shape.update.default(false), size: storyDraft.shape.size.default('S'),
    })).min(1), justification: text }),
    z.strictObject({ change: files, story: storyDraft.pick({ title: true, summary: true, criteria: true }), rules: z.array(text).min(1) }),
  ]),
  packages: z.boolean().default(false),
  expect: z.enum(['pass', 'simplify', 'needs_human']),
  /** What the smaller way must name, or the reason. */
  names: pattern.optional(),
});

export type ProportionalityCase = z.output<typeof proportionalityCase>;

export function judgeProportion({ expect, names }: ProportionalityCase, { verdict, criterion, alternative, reason }: ProportionalityOutput): Judgement {
  if (verdict !== expect) return { passed: false, note: verdict + ' instead of ' + expect + ': ' + reason };
  if (verdict === 'simplify' && !alternative) return { passed: false, note: 'gives no smaller way' };
  return names && !names.test([criterion, alternative, reason].join('\n')) ? { passed: false, note: 'is about something else' } : { passed: true };
}

const playProportionality: Play<ProportionalityCase> = async (context, item) => {
  const { review } = item;
  const means = { means: { packages: item.packages } };
  const turn = async () => {
    if ('plan' in review) {
      const { baseSha } = await stage(context, item.files, {});
      return agentTurn(context, 'proportionality', 'proportionality', baseSha, {
        lot: 'lot-1', steering: { number: steering, ...item.request }, answers: [], plan: { stories: review.plan, justification: review.justification },
      }, means);
    }
    const staged = await stage(context, item.files, review.change);
    return agentTurn(context, 'proportionality', 'proportionality', staged.baseSha, { ...changeBrief(review, staged), rules: review.rules }, means);
  };
  const output = await turn() as ProportionalityOutput;
  return { ...judgeProportion(item, output), output };
};

export const parsePlannerCases = (yaml: string) => readCases(plannerCase, yaml);
export const parseProportionalityCases = (yaml: string) => readCases(proportionalityCase, yaml);

export const plannerSuite: Suite<PlannerCase> = { file: 'planner.yaml', parse: parsePlannerCases, repeat: () => 1, play: playPlanner };
export const proportionalitySuite: Suite<ProportionalityCase> = { file: 'proportionality.yaml', parse: parseProportionalityCases, repeat: () => 1, play: playProportionality };
