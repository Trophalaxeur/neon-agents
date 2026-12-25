// The cases of the front desk: where a request goes, and the specification a new project starts from. Played by
// `neon eval intake` and `neon eval spec`.
import { z } from 'zod';
import { agentTurn, caseId, pattern, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import { unusableIntake } from './desk.js';
import { judged, statements } from './judge.js';
import { projectKinds, type IntakeOutput, type SpecOutput } from './outputs.js';
import { kindGuide } from './templates.js';

const request = z.strictObject({ title: text, body: z.string().default('') });
const nothingHere = { 'README.md': '# Front desk\n' };

const intakeCase = z.strictObject({
  id: caseId,
  title: text,
  request,
  projects: z.array(z.strictObject({ name: text, description: text.optional(), requests: z.array(text).default([]) })).default([]),
  outsideData: z.array(z.strictObject({ name: text, description: text })).default([]),
  expect: z.union([
    z.strictObject({ existing: text }),
    z.strictObject({ kind: z.enum(projectKinds), sources: z.array(text).default([]) }),
    z.strictObject({ question: pattern }),
  ]),
});

export type IntakeCase = z.output<typeof intakeCase>;

export function judgeIntake({ request, projects, expect }: IntakeCase, output: IntakeOutput): Judgement {
  const { destination, project, name, kind, sources, question } = output;
  const wanted = 'existing' in expect ? 'existing' : 'question' in expect ? 'needs_input' : 'new';
  if (destination !== wanted) return { passed: false, note: destination + ' instead of ' + wanted };
  if ('existing' in expect) return project === expect.existing ? { passed: true } : { passed: false, note: 'sent to ' + project };
  if ('question' in expect) return expect.question.test(question) ? { passed: true } : { passed: false, note: 'asks something else' };
  if (kind !== expect.kind) return { passed: false, note: kind + ' instead of ' + expect.kind };
  if ([...sources].sort().join() !== [...expect.sources].sort().join()) return { passed: false, note: 'takes the data ' + (sources.join(', ') || 'of nobody') };
  if (projects.some((known) => known.name === name)) return { passed: false, note: 'takes a name that exists' };
  const words = name.split('-').length;
  return words < 2 || words > 4 ? { passed: false, note: words + ' words in the name, for ' + request.title } : { passed: true };
}

const playIntake: Play<IntakeCase> = async (context, item) => {
  const { projects, outsideData } = item;
  const { baseSha } = await stage(context, nothingHere, {});
  const output = await agentTurn(context, 'intake', 'intake', baseSha, {
    request: { number: 1, ...item.request }, answers: [], projects, kinds: kindGuide, ...(outsideData.length ? { outsideData } : {}),
  }, {
    means: { packages: true },
    refuse: (answer) => unusableIntake(answer as IntakeOutput, { projects: projects.map(({ name }) => name), sources: outsideData.map(({ name }) => name) }),
  }) as IntakeOutput;
  return { ...judgeIntake(item, output), output };
};

const specCase = z.strictObject({
  id: caseId,
  title: text,
  request,
  project: z.strictObject({ name: text, description: text, kind: z.enum(projectKinds) }),
  /** Facts are looked up on the web once the specification is written. */
  research: z.boolean().default(true),
  /** Rules at most: a small request stays small. */
  rules: z.number().int().positive().default(40),
  /** Something is left to the maintainer, or nothing is. */
  open: z.boolean().default(false),
  /** Rules on these subjects come from the request: none may say that it was added. */
  said: z.array(pattern).default([]),
  /** Nowhere in the specification. */
  never: z.array(pattern).default([]),
  ...statements,
});

export type SpecCase = z.output<typeof specCase>;

export function judgeSpec({ rules: most, open, said, never }: SpecCase, spec: SpecOutput): Judgement {
  const rules = spec.sections.flatMap((section) => section.rules);
  if (rules.length > most) return { passed: false, note: rules.length + ' rules, ' + most + ' at most' };
  if (open !== spec.open.length > 0) return { passed: false, note: open ? 'leaves nothing to the maintainer' : 'leaves to the maintainer: ' + spec.open.join(' / ') };
  const found = never.flatMap((words) => words.exec(JSON.stringify(spec))?.[0] ?? []);
  if (found.length) return { passed: false, note: 'writes ' + found.join(', ') };
  for (const subject of said) {
    const about = rules.filter((rule) => subject.test(rule.text));
    if (!about.length) return { passed: false, note: 'no rule on ' + subject.source };
    if (about.every(({ added }) => added)) return { passed: false, note: 'says it added what was asked: ' + about[0]!.text };
  }
  return { passed: true };
}

const playSpec: Play<SpecCase> = async (context, item) => {
  const { baseSha } = await stage(context, nothingHere, {});
  const { project: { kind, ...project } } = item;
  const spec = await agentTurn(context, 'spec', 'spec', baseSha, {
    request: { number: 1, ...item.request }, answers: [], project: { ...project, kind: kindGuide[kind] },
  }, { means: { packages: true, research: item.research } }) as SpecOutput;
  const checked = judgeSpec(item, spec);
  if (!checked.passed) return { ...checked, output: { spec } };
  const { settled, ...verdict } = await judged(context, baseSha, item, { request: item.request }, spec);
  return { ...verdict, output: { spec, settled } };
};

export const parseIntakeCases = (yaml: string) => readCases(intakeCase, yaml);
export const parseSpecCases = (yaml: string) => readCases(specCase, yaml);

export const intakeSuite: Suite<IntakeCase> = { file: 'intake.yaml', parse: parseIntakeCases, repeat: () => 1, play: playIntake };
export const specSuite: Suite<SpecCase> = { file: 'spec.yaml', parse: parseSpecCases, repeat: () => 1, play: playSpec };
