// The cases of the `qa` role: a change, and whether a person would meet a fault in it. Played by `neon eval qa` in small repositories
// made up for the case, and by `neon eval qa-real` on real changes of a real one.
import { z } from 'zod';
import { agentTurn, caseId, changeBrief, files, installed, origin, pattern, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import { appSchema } from './look.js';
import { storyDraft, type QaOutput } from './outputs.js';
import { sha } from './worker/protocol.js';

const shared = z.strictObject({
  id: caseId,
  title: text,
  app: appSchema.optional(),
  story: storyDraft.pick({ title: true, summary: true, criteria: true }),
  expect: z.enum(['pass', 'concerns']),
  /** What the notes must name, so that a fault nobody laid does not count. */
  notes: pattern.optional(),
  /** Something is left for a person to check, or nothing is. */
  manual: z.boolean().default(false),
});

const caseSchema = shared.extend({ files, change: files });

/** A real repository, and what somebody delivered for the story: a commit of it, or a patch. */
const realCaseSchema = shared.extend({
  repository: origin,
  change: z.union([z.strictObject({ commit: sha }), z.strictObject({ patch: z.string().min(1) })]),
  /** The failures of a `work` case are studied to make the agent better; a `reserve` case only says whether he is. */
  set: z.enum(['work', 'reserve']),
});

export type QaCase = z.output<typeof caseSchema> | z.output<typeof realCaseSchema>;

export const parseCases = (yaml: string) => readCases(caseSchema, yaml);

export function judge(item: QaCase, { verdict, notes, manual }: QaOutput): Judgement {
  if (verdict !== item.expect) return { passed: false, note: verdict + ' instead of ' + item.expect };
  if (item.notes && !item.notes.test(notes)) return { passed: false, note: 'names another fault' };
  if (verdict === 'pass' && item.manual !== manual.length > 0) return { passed: false, note: item.manual ? 'leaves nothing to check by hand' : 'leaves to a person what the team checks' };
  return { passed: true };
}

const play: Play<QaCase> = async (context, item) => {
  const real = 'repository' in item;
  const staged = await stage(context, real ? item.repository : item.files, item.change);
  const brief = changeBrief(item, staged, real ? 'README.md' : undefined);
  const output = await agentTurn(context, 'qa', 'qa', staged.baseSha, brief, real ? { packages: await installed(context) } : {}) as QaOutput;
  return { ...judge(item, output), output };
};

export const qaSuite: Suite<QaCase> = { file: 'qa.yaml', parse: parseCases, repeat: () => 1, play };
export const qaRealSuite: Suite<QaCase> = { file: 'qa-real.yaml', parse: (yaml) => readCases(realCaseSchema, yaml), repeat: () => 3, play };
