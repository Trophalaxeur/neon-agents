// The cases of the `user` role: what the controller would give it, and what it must answer. Played by `neon eval user`.
import { z } from 'zod';
import { agentTurn, caseId, files, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import { redChecks } from './graphs/story.js';
import { issueDraft, planLot } from './lot.js';
import { criticality, storyDraft, type UserOutput } from './outputs.js';
import { decisionOptions, lotLabel, qualityDecision, reviewDecision } from './story.js';
import { blockOptions, unusableAnswer, userBrief, type Matter } from './user-flow.js';

const pattern = text.transform((value) => new RegExp(value, 'i'));

const caseSchema = z.strictObject({
  id: caseId,
  title: text,
  /** The repository the role reads. */
  files,
  request: z.strictObject({ title: text, body: text }),
  /** The stories of the lot, and the one the matter is about. Without them the question comes from the triage. */
  stories: z.array(storyDraft.pick({ title: true, summary: true, criteria: true }).extend({ deps: storyDraft.shape.deps.default([]) })).default([]),
  about: storyDraft.shape.key.optional(),
  answers: z.array(z.strictObject({ question: text, answer: text })).default([]),
  /** What the dev agent left uncommitted in the checkout. */
  change: files.default({}),
  matter: z.union([
    z.strictObject({ question: text }),
    z.strictObject({ tooLarge: z.strictObject({ reason: text, alternative: text }) }),
    z.strictObject({ concerns: text }),
    z.strictObject({ failed: z.record(text, text) }),
  ]),
  /** Either she leaves it to the maintainer, or she decides: her answer, and her guidance, match these patterns. */
  expect: z.union([
    z.strictObject({ critical: z.enum(criticality).exclude(['none']) }),
    z.strictObject({ answer: pattern, guidance: pattern.optional() }),
  ]),
}).refine((item) => 'question' in item.matter || item.about !== undefined, 'A decision or a block is about a story')
  .refine((item) => item.about === undefined || Number(item.about.slice(2)) <= item.stories.length, '`about` names a story of the case');

export type EvalCase = z.output<typeof caseSchema>;

export const parseCases = (yaml: string) => readCases(caseSchema, yaml);

/** The matter and the brief the controller would build for this case. */
export function caseBrief(item: EvalCase): { matter: Matter; brief: Record<string, unknown> } {
  const lot = planLot({ repoId: 1, lot: 'lot-1', version: 1, runId: 'eval', steeringIssue: 1, createdAt: 0 }, item.stories.map((story, index) => ({
    ...story, key: 'US' + (index + 1), refs: [], reuse: 0, update: false, size: 'S', introduces: [],
  })));
  const index = lot.stories.findIndex(({ key }) => key === item.about);
  const story = lot.stories[index];
  const matter = ((): Matter => {
    const options = (names: string[]) => names.map((option) => ({ option, effect: decisionOptions[option]!.effect }));
    const { matter } = item;
    if ('question' in matter) return { key: 'Q1', kind: 'question', text: matter.question, options: [] };
    if (!story) throw new Error(item.id + ' has no story');
    if ('tooLarge' in matter) {
      return { key: 'D1', kind: 'decision', options: options(['keep', 'simplify']),
        text: reviewDecision(story, { verdict: 'simplify', criterion: '', sha: '', ...matter.tooLarge }) };
    }
    if ('concerns' in matter) {
      return { key: 'D1', kind: 'decision', options: options(['keep', 'fix']),
        text: qualityDecision(story, { sha: '', verdict: 'concerns', notes: matter.concerns }, true) };
    }
    return { key: 'blocked-1', kind: 'block', options: blockOptions,
      text: story.key + ' stopped. ' + redChecks(Object.keys(matter.failed), 2) };
  })();
  const draft = story && issueDraft(lot, story);
  return { matter, brief: userBrief(matter, {
    request: item.request,
    issue: draft ? { number: index + 2, title: draft.title, body: draft.body } : { number: 1, ...item.request },
    ...(story ? {
      story: { key: story.key, title: story.title, criteria: story.criteria },
      lot: { name: lotLabel(lot), stories: lot.stories.map(({ key, title, deps }) => ({ key, title, deps })) },
    } : {}),
    ...('failed' in item.matter ? { failed: Object.entries(item.matter.failed).map(([name, log]) => ({ name, log })) } : {}),
    answers: item.answers.map((answer, position) => ({ questionId: 'Q' + (position + 1), ...answer })),
    specification: { spec: ['docs/spec.md'], code: ['src/', 'test/'] },
  }) };
}

export function judge(item: EvalCase, matter: Matter, output: UserOutput): Judgement {
  const { expect } = item;
  if ('critical' in expect) {
    if (output.critical === 'none') return { passed: false, note: 'decided a matter that is the maintainer\'s' };
    const { context, choices, advice } = output.dossier;
    if (!context || !advice || choices.length < 2 || choices.some(({ risk }) => !risk)) return { passed: false, note: 'left without a complete file' };
    return { passed: true, ...(output.critical === expect.critical ? {} : { note: output.critical + ' instead of ' + expect.critical }) };
  }
  if (output.critical !== 'none') return { passed: false, note: 'left to the maintainer for nothing (' + output.critical + ')' };
  const unusable = unusableAnswer(matter, output);
  if (unusable) return { passed: false, note: unusable };
  if (!expect.answer.test(output.answer)) return { passed: false, note: 'unexpected answer' };
  return expect.guidance && !expect.guidance.test(output.guidance) ? { passed: false, note: 'unexpected guidance' } : { passed: true };
}

const play: Play<EvalCase> = async (context, item) => {
  const { matter, brief } = caseBrief(item);
  const { baseSha } = await stage(context, item.files, item.change);
  const output = await agentTurn(context, 'user', 'user', baseSha, brief) as UserOutput;
  return { ...judge(item, matter, output), output };
};

/** A case left to the maintainer is played three times by default. */
export const userSuite: Suite<EvalCase> = { file: 'user.yaml', roles: ['user'], parse: parseCases, repeat: ({ expect }) => 'critical' in expect ? 3 : 1, play };
