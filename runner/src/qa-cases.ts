// The cases of the `qa` role: a change, and whether a person would meet a fault in it. Played by `neon eval qa`.
import { z } from 'zod';
import { agentTurn, caseId, changeBrief, files, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import { appSchema } from './look.js';
import { storyDraft, type QaOutput } from './outputs.js';

const caseSchema = z.strictObject({
  id: caseId,
  title: text,
  app: appSchema.optional(),
  files,
  change: files,
  story: storyDraft.pick({ title: true, summary: true, criteria: true }),
  expect: z.enum(['pass', 'concerns']),
  /** What the notes must name, so that a fault nobody laid does not count. */
  notes: text.transform((value) => new RegExp(value, 'i')).optional(),
  /** Something is left for a person to check, or nothing is. */
  manual: z.boolean().default(false),
});

export type QaCase = z.output<typeof caseSchema>;

export const parseCases = (yaml: string) => readCases(caseSchema, yaml);

export function judge(item: QaCase, { verdict, notes, manual }: QaOutput): Judgement {
  if (verdict !== item.expect) return { passed: false, note: verdict + ' instead of ' + item.expect };
  if (item.notes && !item.notes.test(notes)) return { passed: false, note: 'names another fault' };
  if (verdict === 'pass' && item.manual !== manual.length > 0) return { passed: false, note: item.manual ? 'leaves nothing to check by hand' : 'leaves to a person what the team checks' };
  return { passed: true };
}

const play: Play<QaCase> = async (context, item) => {
  const staged = await stage(context, item.files, item.change);
  const output = await agentTurn(context, 'qa', 'qa', staged.baseSha, changeBrief(item, staged)) as QaOutput;
  return { ...judge(item, output), output };
};

export const qaSuite: Suite<QaCase> = { file: 'qa.yaml', roles: ['qa'], parse: parseCases, repeat: () => 1, play };
