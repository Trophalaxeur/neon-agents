// The judge of the recorded cases, for the answers code cannot read: a specification, a plan, a report. He gets statements
// about an answer and settles each with yes or no, quoting the words it rests on. He is never told which one is expected.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { agentTurn, caseId, readCases, stage, text, type Judgement, type Play, type PlayContext, type Suite } from './bench.js';
import type { JudgeOutput } from './outputs.js';
import { parseRole, type ResolvedRole } from './roles.js';

/** What a case has the judge check: statements that must be true of the answer, and others that must not. */
export const statements = { holds: z.array(text).default([]), lacks: z.array(text).default([]) };

export interface Statements {
  holds: string[];
  lacks: string[];
}

export interface Settled {
  statement: string;
  holds: boolean;
  evidence: string;
}

const file = fileURLToPath(new URL('../../evals/judge.md', import.meta.url));

/** He is no member of the team, so he is not among its roles. */
export function judgeRole(): ResolvedRole {
  const role = parseRole(readFileSync(file, 'utf8'), file);
  return { ...role, version: 'judge@' + role.header.version };
}

/** Every text of an answer, in order. */
function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(textsOf) : [];
}

const letters = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Why an answer of the judge cannot be used: a statement left out, or a yes that rests on words nobody wrote. */
export function unusableJudgement(asked: { id: string }[], work: unknown, { answers }: JudgeOutput): string | undefined {
  const ids = answers.map(({ id }) => id);
  if (ids.length !== asked.length || asked.some(({ id }) => !ids.includes(id))) return 'Answer each statement once: ' + asked.map(({ id }) => id).join(', ') + '.';
  const said = letters(textsOf(work).join(' '));
  const invented = answers.filter(({ holds, evidence }) => holds && (!letters(evidence) || !evidence.split(/…|\.\.\./).every((part) => said.includes(letters(part))))).map(({ id }) => id);
  return invented.length ? 'These words are not in the work: ' + invented.join(', ') + '.' : undefined;
}

export function verdictOf({ holds, lacks }: Statements, settled: Settled[]): Judgement {
  const isTrue = (statement: string) => settled.find((item) => item.statement === statement)!.holds;
  const problems = [
    ...holds.filter((statement) => !isTrue(statement)).map((statement) => 'not true: ' + statement),
    ...lacks.filter(isTrue).map((statement) => 'true: ' + statement),
  ];
  return problems.length ? { passed: false, note: problems.join(' / ') } : { passed: true };
}

const tries = 3;

/** Has the judge read an answer. `material` is what the role that wrote it was given. */
export async function judged(context: PlayContext, baseSha: string, expected: Statements, material: unknown, work: unknown): Promise<Judgement & { settled: Settled[] }> {
  // In an order that does not tell which ones are expected.
  const asked = [...expected.holds, ...expected.lacks].sort().map((statement, index) => ({ id: 'S' + (index + 1), statement }));
  if (!asked.length) return { passed: true, settled: [] };
  let refused: string | undefined;
  for (let round = 1; round <= tries; round++) {
    const { answers } = await agentTurn(context, judgeRole(), 'judge-' + round, baseSha, {
      material, work, statements: asked, ...(refused ? { previousAnswerRefused: refused } : {}),
    }) as JudgeOutput;
    refused = unusableJudgement(asked, work, { answers });
    if (refused) continue;
    const settled = asked.map(({ id, statement }) => {
      const { holds, evidence } = answers.find((answer) => answer.id === id)!;
      return { statement, holds, evidence };
    });
    return { ...verdictOf(expected, settled), settled };
  }
  throw new Error('The judge gave no usable answer: ' + refused);
}

const caseSchema = z.strictObject({
  id: caseId,
  title: text,
  material: z.unknown(),
  /** An answer written for the case, good or not. */
  work: z.unknown(),
  ...statements,
}).refine(({ holds, lacks }) => holds.length + lacks.length > 0, 'There is nothing to judge');

export type JudgeCase = z.output<typeof caseSchema>;

const play: Play<JudgeCase> = async (context, { material, work, ...item }) => {
  const { baseSha } = await stage(context, { 'README.md': '# ' + item.title + '\n' }, {});
  const { settled, ...verdict } = await judged(context, baseSha, item, material, work);
  return { ...verdict, output: settled };
};

/** Checks the judge himself: `neon eval judge`. */
export const judgeSuite: Suite<JudgeCase> = { file: 'judge.yaml', parse: (yaml) => readCases(caseSchema, yaml), repeat: () => 1, play };
