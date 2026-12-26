// Structured outputs of the read-only roles: a strict JSON schema sent to the model, and the Zod schema the
// controller validates it with. Validation is about shape; limits (lot size, budgets) are gates, so an
// oversized plan is parsed, counted and refused with its count rather than rejected as malformed.
import { z } from 'zod';
import { stepActions, visitsSchema } from './look.js';
import { maxLookups, withoutLinks } from './research.js';

const text = (max: number) => z.string().trim().max(max);
const ref = z.string().trim().min(1).max(300);

export const triageOutput = z.strictObject({
  route: z.enum(['prepare-backlog', 'fix', 'story', 'needs_input']),
  reason: text(1000).min(1),
  refs: z.array(ref).max(30),
  question: text(2000),
  /** What to look up on the web before anybody plans. */
  research: z.array(text(400).min(1)).max(maxLookups).default([]),
}).refine((value) => (value.route === 'needs_input') === (value.question.length > 0),
  'A question goes with needs_input, and only with it');

/** Words that come from the web. */
const plainWords = (max: number) => text(max).transform(withoutLinks);

/** What the web says, question by question; each fact names the page that states it. */
export const researchOutput = z.strictObject({
  answers: z.array(z.strictObject({
    question: text(400).min(1),
    facts: z.array(z.strictObject({
      text: plainWords(600).pipe(z.string().min(1)), url: text(1000).min(1), quote: plainWords(500).pipe(z.string().min(1)), published: z.string().trim().regex(/^(?:\d{4}(?:-\d{2}){0,2})?$/),
    })).max(5),
    /** What could not be found. */
    missing: plainWords(1000),
  })).min(1).max(maxLookups),
});

export const storyDraft = z.strictObject({
  key: z.string().regex(/^US[1-9]\d{0,3}$/),
  title: text(200).min(1),
  summary: text(2000),
  criteria: z.array(text(500).min(1)).min(1).max(20),
  deps: z.array(z.string().regex(/^US[1-9]\d{0,3}$/)).max(20),
  refs: z.array(ref).max(20),
  reuse: z.number().int().nonnegative().safe(),
  update: z.boolean(),
  size: z.enum(['S', 'M', 'L']),
  introduces: z.array(z.enum(['dependency', 'service', 'contract'])).max(3),
});

export const plannerOutput = z.strictObject({
  outcome: z.enum(['plan', 'needs_input', 'blocked']),
  message: text(2000),
  stories: z.array(storyDraft).max(5000),
  justification: text(2000),
});

export const proportionalityOutput = z.strictObject({
  verdict: z.enum(['pass', 'simplify', 'needs_human']),
  criterion: text(500),
  alternative: text(2000),
  reason: text(1000).min(1),
});

export const qaOutput = z.strictObject({
  verdict: z.enum(['pass', 'concerns']),
  notes: text(4000),
  /** What nobody in the team can check: never a reason to send the story back, always repeated to the maintainer. */
  manual: z.array(text(1000).min(1)).max(10).default([]),
});

/** What to do in the application to see whether a change does what its story asks. */
export const visitOutput = z.strictObject({ visits: visitsSchema });

export const lookOutput = z.strictObject({
  /** `unclear`: the visits were wrong, not the application; they are written again, once. */
  verdict: z.enum(['pass', 'concerns', 'unclear']),
  notes: text(4000),
});

/** Why a choice belongs to the maintainer; `none` lets the `user` role make it. */
export const criticality = ['none', 'safety', 'spending', 'private-data', 'legal', 'irreversible', 'scope'] as const;

/** What the maintainer reads to decide by themselves; its fields are empty when the role settles the matter. */
const dossier = z.strictObject({
  context: text(6000),
  /** The ways out, the advised one first. `answer` is a full answer, or one of the options of the matter. */
  choices: z.array(z.strictObject({ answer: text(2000).min(1), effect: text(2000).min(1), risk: text(2000) })).max(6),
  unknowns: z.array(text(1000).min(1)).max(12),
  advice: text(3000),
});

export const userOutput = z.strictObject({
  answer: text(2000).min(1),
  /** What to leave out, for the option `reduce`. */
  guidance: text(2000),
  reason: text(1000).min(1),
  critical: z.enum(criticality),
  dossier,
});

/** What a project Neon creates may be; `templates/<kind>/` is what it starts from. */
export const projectKinds = ['web', 'command'] as const;

/** Where a request of the front desk goes. */
export const intakeOutput = z.strictObject({
  destination: z.enum(['new', 'existing', 'needs_input']),
  /** The known project of `existing`. */
  project: text(100),
  /** Name, description and kind of a `new` project. */
  name: text(36),
  description: text(300),
  kind: z.enum([...projectKinds, 'none']),
  /** Outside data a `new` project shows. */
  sources: z.array(text(32).min(1)).max(5),
  reason: text(1000).min(1),
  question: text(2000),
}).refine((value) => value.destination !== 'needs_input' || value.question.length > 0, 'needs_input goes with a question')
  .refine((value) => value.destination !== 'existing' || value.project.length > 0, 'existing goes with the name of a project')
  .refine((value) => value.destination !== 'new' || (value.kind !== 'none' && value.description.length > 0 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.name)),
    'new goes with a kind, a description, and a name of lower-case words with hyphens');

export const specOutput = z.strictObject({
  title: text(100).min(1),
  summary: text(1500).min(1),
  sections: z.array(z.strictObject({
    heading: text(100).min(1),
    /** `added`: the request does not say so, the role settled it. */
    rules: z.array(z.strictObject({ text: text(600).min(1), added: z.boolean() })).min(1).max(30),
  })).min(1).max(15),
  examples: z.array(text(800).min(1)).max(20),
  outOfScope: z.array(text(400).min(1)).max(20),
  /** What only the maintainer may settle. */
  open: z.array(text(600).min(1)).max(10),
});

/** The lists of a report; the story comes first. */
export const reportSections = ['story', 'choices', 'failures', 'interventions', 'left'] as const;

const told = z.array(z.strictObject({ text: text(2000).min(1), facts: z.array(z.string().regex(/^F[1-9]\d{0,3}$/)).min(1).max(60) })).max(40);

/** What happened to a request, told for the person who asked; each entry names the facts it tells. */
export const reportOutput = z.strictObject({
  language: z.enum(['fr', 'en']),
  title: text(150).min(1),
  story: told.min(1),
  choices: told,
  failures: told,
  interventions: told,
  left: told,
});

/** What the judge of the recorded cases says of each statement, with the words of the answer that settle it. */
export const judgeOutput = z.strictObject({
  answers: z.array(z.strictObject({ id: z.string().regex(/^S[1-9]\d?$/), evidence: text(1000), holds: z.boolean() })).min(1).max(30),
});

export type TriageOutput = z.infer<typeof triageOutput>;
export type ResearchOutput = z.infer<typeof researchOutput>;
export type StoryDraft = z.infer<typeof storyDraft>;
export type PlannerOutput = z.infer<typeof plannerOutput>;
export type ProportionalityOutput = z.infer<typeof proportionalityOutput>;
export type QaOutput = z.infer<typeof qaOutput>;
export type VisitOutput = z.infer<typeof visitOutput>;
export type LookOutput = z.infer<typeof lookOutput>;
export type UserOutput = z.infer<typeof userOutput>;
export type IntakeOutput = z.infer<typeof intakeOutput>;
export type SpecOutput = z.infer<typeof specOutput>;
export type ReportOutput = z.infer<typeof reportOutput>;
export type JudgeOutput = z.infer<typeof judgeOutput>;
export type ReportSection = typeof reportSections[number];
export type ProjectKind = typeof projectKinds[number];

export const readOutputs = {
  'triage@1': triageOutput,
  'research@1': researchOutput,
  'planner@1': plannerOutput,
  'proportionality@1': proportionalityOutput,
  'qa@1': qaOutput,
  'user@1': userOutput,
  'visit@1': visitOutput,
  'look@1': lookOutput,
  'intake@1': intakeOutput,
  'spec@1': specOutput,
  'report@1': reportOutput,
  'judge@1': judgeOutput,
} as const;

export type ReadOutputId = keyof typeof readOutputs;

export function isReadOutput(id: string): id is ReadOutputId {
  return Object.hasOwn(readOutputs, id);
}

type JsonSchema = Record<string, unknown>;
const str: JsonSchema = { type: 'string' };
const strings: JsonSchema = { type: 'array', items: str };
const strict = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const oneOf = (values: readonly string[]): JsonSchema => ({ type: 'string', enum: [...values] });

/** Strict structured-output schemas: every property required, nothing else allowed. */
export const outputJsonSchemas: Record<ReadOutputId, JsonSchema> = {
  'triage@1': strict({
    route: oneOf(['prepare-backlog', 'fix', 'story', 'needs_input']), reason: str, refs: strings, question: str, research: strings,
  }),
  'research@1': strict({ answers: { type: 'array', items: strict({
    question: str, facts: { type: 'array', items: strict({ text: str, url: str, quote: str, published: str }) }, missing: str,
  }) } }),
  'planner@1': strict({
    outcome: oneOf(['plan', 'needs_input', 'blocked']),
    message: str,
    stories: {
      type: 'array',
      items: strict({
        key: str, title: str, summary: str, criteria: strings, deps: strings, refs: strings,
        reuse: { type: 'integer' }, update: { type: 'boolean' }, size: oneOf(['S', 'M', 'L']),
        introduces: { type: 'array', items: oneOf(['dependency', 'service', 'contract']) },
      }),
    },
    justification: str,
  }),
  'proportionality@1': strict({
    verdict: oneOf(['pass', 'simplify', 'needs_human']), criterion: str, alternative: str, reason: str,
  }),
  'qa@1': strict({ verdict: oneOf(['pass', 'concerns']), notes: str, manual: strings }),
  'user@1': strict({
    answer: str, guidance: str, reason: str, critical: oneOf(criticality),
    dossier: strict({
      context: str, choices: { type: 'array', items: strict({ answer: str, effect: str, risk: str }) }, unknowns: strings, advice: str,
    }),
  }),
  'visit@1': strict({ visits: { type: 'array', items: strict({
    name: str, steps: { type: 'array', items: strict({ action: oneOf(stepActions), target: str, value: str }) },
  }) } }),
  'look@1': strict({ verdict: oneOf(['pass', 'concerns', 'unclear']), notes: str }),
  'intake@1': strict({
    destination: oneOf(['new', 'existing', 'needs_input']), project: str, name: str, description: str, kind: oneOf([...projectKinds, 'none']), sources: strings, reason: str, question: str,
  }),
  'spec@1': strict({
    title: str, summary: str,
    sections: { type: 'array', items: strict({ heading: str, rules: { type: 'array', items: strict({ text: str, added: { type: 'boolean' } }) } }) },
    examples: strings, outOfScope: strings, open: strings,
  }),
  'report@1': strict({
    language: oneOf(['fr', 'en']), title: str,
    ...Object.fromEntries(reportSections.map((name) => [name, { type: 'array', items: strict({ text: str, facts: strings }) }])),
  }),
  'judge@1': strict({ answers: { type: 'array', items: strict({ id: str, evidence: str, holds: { type: 'boolean' } }) } }),
};

export function parseOutput(id: ReadOutputId, value: unknown):
  { ok: true; value: unknown } | { ok: false; error: string } {
  const parsed = readOutputs[id].safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: z.prettifyError(parsed.error).slice(0, 1000) };
}
