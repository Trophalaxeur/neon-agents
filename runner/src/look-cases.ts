// The cases of the `visit` and `look` roles: a change to a small application, really used in the browser, and whether a
// user would notice a fault. Played by `neon eval look`.
import { z } from 'zod';
import { agentTurn, caseId, files, readCases, settled, stage, text, type Play, type Suite } from './bench.js';
import { appSchema, type PlayReport } from './look.js';
import { storyDraft, type LookOutput, type VisitOutput } from './outputs.js';
import { maxLooks } from './story-flow.js';

const caseSchema = z.strictObject({
  id: caseId,
  title: text,
  app: appSchema,
  files,
  change: files,
  /** Laid in the change: the same text, but for this. */
  fault: z.strictObject({ file: text, from: z.string().min(1), to: z.string() }).optional(),
  story: storyDraft.pick({ title: true, summary: true, criteria: true }),
  expect: z.enum(['pass', 'concerns']),
  /** What the notes must name, so that a fault nobody laid does not count. */
  notes: text.transform((value) => new RegExp(value, 'i')).optional(),
}).refine(({ change, fault }) => !fault || change[fault.file]?.split(fault.from).length === 2, '`fault.from` stands once in the changed file')
  .transform(({ fault, ...item }) => fault ? { ...item, change: { ...item.change, [fault.file]: item.change[fault.file]!.replace(fault.from, () => fault.to) } } : item);

export type LookCase = z.output<typeof caseSchema>;

export const parseCases = (yaml: string) => readCases(caseSchema, yaml);

const play: Play<LookCase> = async (context, item) => {
  const { baseSha, candidateSha } = await stage(context, item.files, item.change);
  const { summary, ...story } = item.story;
  const input = {
    story: { key: 'US1', issue: 1, size: 'S', refs: ['docs/spec.md'], ...story, text: summary },
    base: baseSha, specification: { spec: ['docs/spec.md'], code: ['src/', 'public/'] }, answers: [], candidate: candidateSha,
    changes: Object.entries(item.change).map(([path, content]) => ({ path, lines: content.split('\n').length, removed: 0 })), app: item.app,
  };
  let unclear: { visits: PlayReport['visits']; why: string } | undefined;
  for (let round = 1; ; round++) {
    const { visits } = await agentTurn(context, 'visit', 'visit-' + round, baseSha, { ...input, ...(unclear ? { unclear } : {}) }) as VisitOutput;
    const played = await settled(context, 'play-' + round, { op: 'playStart', sha: candidateSha, app: item.app, visits });
    if (played.outcome !== 'play') throw new Error('The browser did not run: ' + played.outcome);
    const { report } = played;
    const { verdict, notes } = await agentTurn(context, 'look', 'look-' + round, baseSha, { ...input, report }, { pictures: 'play-' + round }) as LookOutput;
    if (verdict === 'unclear' && round < maxLooks) {
      unclear = { visits: report.visits, why: notes };
      continue;
    }
    const steps = report.visits.flatMap((visit) => visit.steps);
    const output = { verdict, notes, round, visits: visits.length, steps: steps.length, failed: steps.filter(({ ok }) => !ok), errors: report.visits.flatMap(({ errors }) => errors) };
    if (verdict !== item.expect) return { passed: false, note: verdict + ' instead of ' + item.expect, output };
    return item.notes && !item.notes.test(notes) ? { passed: false, note: 'names another fault', output } : { passed: true, output };
  }
};

export const lookSuite: Suite<LookCase> = { file: 'look.yaml', roles: ['visit', 'look'], parse: parseCases, repeat: () => 1, play };
