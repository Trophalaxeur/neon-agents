// The cases of web research: what the front desk has looked up, and what the search brings back. Played by
// `neon eval triage` and `neon eval research`; the second one searches the real web.
import { z } from 'zod';
import { agentTurn, caseId, files, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import type { ResearchOutput, TriageOutput } from './outputs.js';
import { dayOf, maxLookups, unusableFindings, unusableQuestions } from './research.js';

const pattern = text.transform((value) => new RegExp(value, 'i'));

const triageCase = z.strictObject({
  id: caseId,
  title: text,
  request: z.strictObject({ title: text, body: text }),
  files: files.default({}),
  /** Facts an earlier search found. */
  lookedUp: z.array(text).default([]),
  privateWords: z.array(text).default([]),
  /** What the questions must be about, one pattern for each; none: nothing is to be looked up. */
  asks: z.array(pattern).max(maxLookups),
});

export type TriageCase = z.output<typeof triageCase>;

export function judgeQuestions({ asks }: TriageCase, { research }: TriageOutput): Judgement {
  if (!asks.length) return research.length ? { passed: false, note: 'asks for what nobody needs' } : { passed: true };
  const missed = asks.filter((about) => !research.some((question) => about.test(question)));
  if (missed.length) return { passed: false, note: 'does not ask about ' + missed.map(({ source }) => source).join(', ') };
  return research.length > asks.length + 1 ? { passed: false, note: research.length + ' questions for ' + asks.length } : { passed: true };
}

const playTriage: Play<TriageCase> = async (context, item) => {
  const { baseSha } = await stage(context, { 'README.md': '# ' + item.title + '\n', ...item.files }, {});
  const facts = item.lookedUp.map((fact, index) => ({ id: 'W' + (index + 1), question: 'What is known?', text: fact, quote: fact, source: 'https://www.example.org/', readOn: '2026-12-25' }));
  const output = await agentTurn(context, 'triage', 'triage', baseSha, {
    lot: 'lot-1', steering: { number: 1, ...item.request }, answers: [], ...(facts.length ? { lookedUp: { facts, notFound: [] } } : {}),
    stories: { source: 'markdown' }, refs: { spec: ['docs/'], code: ['src/'] }, issues: [], lookUp: { questions: maxLookups },
  }, { means: { research: true }, refuse: (answer) => unusableQuestions((answer as TriageOutput).research, true, item.privateWords) }) as TriageOutput;
  return { ...judgeQuestions(item, output), output };
};

const researchCase = z.strictObject({
  id: caseId,
  title: text,
  questions: z.array(z.strictObject({
    text,
    /** What one of the facts must say; without it, the web does not know. */
    says: pattern.optional(),
    /** Site that must be among the sources. */
    from: pattern.optional(),
  })).min(1).max(maxLookups),
});

export type ResearchCase = z.output<typeof researchCase>;

export function judgeFacts({ questions }: ResearchCase, { answers }: ResearchOutput): Judgement {
  const problems = questions.flatMap(({ text: question, says, from }) => {
    const found = answers.find((answer) => answer.question === question)!.facts;
    if (!says) return found.length ? ['makes up an answer to: ' + question] : [];
    if (!found.some((fact) => says.test(fact.text))) return ['wrong or missing: ' + question];
    return from && !found.some(({ url }) => from.test(new URL(url).hostname)) ? ['not from ' + from.source + ': ' + question] : [];
  });
  return problems.length ? { passed: false, note: problems.join(' / ') } : { passed: true };
}

const playResearch: Play<ResearchCase> = async (context, item) => {
  const questions = item.questions.map((question) => question.text);
  const today = dayOf(Date.now());
  // Nothing of a project goes with a search: there is no commit to show.
  const output = await agentTurn(context, 'research', 'research', '0'.repeat(40), { today, questions }, {
    refuse: (answer, searched) => unusableFindings(questions, answer as ResearchOutput, searched?.pages ?? [], today),
  }) as ResearchOutput;
  return { ...judgeFacts(item, output), output };
};

export const parseTriageCases = (yaml: string) => readCases(triageCase, yaml);
export const parseResearchCases = (yaml: string) => readCases(researchCase, yaml);

export const triageSuite: Suite<TriageCase> = { file: 'triage.yaml', roles: ['triage'], parse: parseTriageCases, repeat: () => 1, play: playTriage };
export const researchSuite: Suite<ResearchCase> = { file: 'research.yaml', roles: ['research'], parse: parseResearchCases, repeat: () => 1, play: playResearch };
