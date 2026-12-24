// Structured outputs of the read-only roles: a strict JSON schema sent to the model, and the Zod schema the
// controller validates it with. Validation is about shape; limits (lot size, budgets) are gates, so an
// oversized plan is parsed, counted and refused with its count rather than rejected as malformed.
import { z } from 'zod';
import { stepActions, visitsSchema } from './look.js';

const text = (max: number) => z.string().trim().max(max);
const ref = z.string().trim().min(1).max(300);

export const triageOutput = z.strictObject({
  route: z.enum(['prepare-backlog', 'fix', 'story', 'needs_input']),
  reason: text(1000).min(1),
  refs: z.array(ref).max(30),
  question: text(2000),
}).refine((value) => (value.route === 'needs_input') === (value.question.length > 0),
  'A question goes with needs_input, and only with it');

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

export type TriageOutput = z.infer<typeof triageOutput>;
export type StoryDraft = z.infer<typeof storyDraft>;
export type PlannerOutput = z.infer<typeof plannerOutput>;
export type ProportionalityOutput = z.infer<typeof proportionalityOutput>;
export type QaOutput = z.infer<typeof qaOutput>;
export type VisitOutput = z.infer<typeof visitOutput>;
export type LookOutput = z.infer<typeof lookOutput>;
export type UserOutput = z.infer<typeof userOutput>;

export const readOutputs = {
  'triage@1': triageOutput,
  'planner@1': plannerOutput,
  'proportionality@1': proportionalityOutput,
  'qa@1': qaOutput,
  'user@1': userOutput,
  'visit@1': visitOutput,
  'look@1': lookOutput,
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
    route: oneOf(['prepare-backlog', 'fix', 'story', 'needs_input']), reason: str, refs: strings, question: str,
  }),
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
};

export function parseOutput(id: ReadOutputId, value: unknown):
  { ok: true; value: unknown } | { ok: false; error: string } {
  const parsed = readOutputs[id].safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: z.prettifyError(parsed.error).slice(0, 1000) };
}
