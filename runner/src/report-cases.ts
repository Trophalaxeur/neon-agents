// The cases of the `report` role: the facts of a request that is over, and how they are told. Played by `neon eval report`.
import { z } from 'zod';
import { agentTurn, caseId, readCases, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import { judged, statements } from './judge.js';
import { reportSections, type ReportOutput } from './outputs.js';
import { unusableReport, type Fact } from './report.js';

const factKinds = ['step', 'milestone', 'choice', 'failure', 'intervention', 'left'] as const satisfies Fact['kind'][];

const caseSchema = z.strictObject({
  id: caseId,
  title: text,
  request: z.strictObject({ title: text, body: text }),
  language: z.enum(['fr', 'en']),
  /** In the order things happened: the time as `HH:MM`, the kind, who, and what. */
  facts: z.array(z.tuple([z.string().regex(/^\d{2}:\d{2}$/), z.enum(factKinds), text, text])).min(1),
  ...statements,
});

export type ReportCase = z.output<typeof caseSchema>;

const factsOf = ({ facts }: ReportCase): Fact[] => facts.map(([at, kind, who, words], index) => (
  { id: 'F' + (index + 1), at: Date.parse('2026-12-25T' + at + ':00Z'), kind, who, text: words, events: [] }));

/** What a reader who does not program cannot use: a fact, a story, a commit, a file. */
const jargon = /\b(?:F\d+|US\d+|[0-9a-f]{7,40}|[\w.-]+\/[\w./-]+\.\w{1,5}|\w+\.(?:m?js|ts|json|css|html))\b/;
const emoji = /\p{Extended_Pictographic}/u;
const longest = { choices: 9 };

export function judgeReport(item: ReportCase, report: ReportOutput): Judgement {
  if (report.language !== item.language) return { passed: false, note: 'written in ' + report.language };
  const texts = [report.title, ...reportSections.flatMap((name) => report[name].map((entry) => entry.text))];
  const found = texts.flatMap((words) => jargon.exec(words)?.[0] ?? emoji.exec(words)?.[0] ?? []);
  if (found.length) return { passed: false, note: 'writes ' + [...new Set(found)].join(', ') };
  if (report.story.length < 4 || report.story.length > 8) return { passed: false, note: report.story.length + ' paragraphs' };
  return report.choices.length > longest.choices ? { passed: false, note: report.choices.length + ' choices' } : { passed: true };
}

const play: Play<ReportCase> = async (context, item) => {
  const { baseSha } = await stage(context, { 'README.md': '# Front desk\n' }, {});
  const { request } = item;
  const facts = factsOf(item);
  const given = { request, facts: facts.map(({ id, kind, who, text: words }, index) => ({ id, at: item.facts[index]![0], kind, who, text: words })) };
  const report = await agentTurn(context, 'report', 'report', baseSha, given, { refuse: (answer) => unusableReport(facts, answer as ReportOutput) }) as ReportOutput;
  const checked = judgeReport(item, report);
  if (!checked.passed) return { ...checked, output: { report } };
  const { settled, ...verdict } = await judged(context, baseSha, item, given, report);
  return { ...verdict, output: { report, settled } };
};

export const parseReportCases = (yaml: string) => readCases(caseSchema, yaml);

export const reportSuite: Suite<ReportCase> = { file: 'report.yaml', parse: parseReportCases, repeat: () => 1, play };
