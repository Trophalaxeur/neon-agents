// The cases of the `dev` role: a story to write for real. The change is then judged by tests the agent never saw, laid over it
// beside those of the repository and his own, and run where Neon runs the checks. Played by `neon eval dev` in small repositories
// made up for the case, and by `neon eval dev-real` in a real one, as it was before a defect was fixed.
import { z } from 'zod';
import { caseId, files, installed, origin, pattern, readCases, restage, roleTurn, settled, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import type { Check } from './config.js';
import { appSchema } from './look.js';
import { storyDraft } from './outputs.js';
import { mayWrite, rewrittenTests, rightsFor } from './policy.js';
import type { Change } from './worker/protocol.js';

const shared = z.strictObject({
  id: caseId,
  title: text,
  story: storyDraft.pick({ title: true, summary: true, criteria: true }).extend({ size: storyDraft.shape.size.default('S') }),
  app: appSchema.optional(),
  /** The repository holds a first version that came back: what its checks or its reviews said, each line named after one of them. */
  feedback: z.array(text).default([]),
  expect: z.union([
    /** Finished: the hidden tests pass, and the choice the story left open is told. */
    z.strictObject({ proof: files, tells: pattern.optional() }),
    z.strictObject({ question: pattern }),
    /** Asks for a package its manifest names. */
    z.strictObject({ install: pattern }),
  ]),
});

const caseSchema = shared.extend({
  files,
  /** The project may use packages of npm. */
  packages: z.boolean().default(false),
  /** The one check of the project; it runs the hidden tests too. */
  check: text.default('node --test'),
});

/** A real repository, with the packages of its lock file and no other: a turn that stops to install one proves nothing here. */
const realCaseSchema = shared.extend({
  repository: origin,
  /** The failures of a `work` case are studied to make the agent better; a `reserve` case only says whether he is. */
  set: z.enum(['work', 'reserve']),
  check: text.default('npm test'),
});

export type DevCase = z.output<typeof caseSchema> | z.output<typeof realCaseSchema>;

const writePaths = ['src/', 'public/', 'test/', 'docs/', 'package.json', 'README.md'];
/** The tests of a real repository are many, and share two processors. */
const realVerifyTimeoutMs = 600_000;

const textOf = (left: Change[], path: string) => Buffer.from(left.find((change) => change.path === path)?.content ?? '', 'base64').toString();

/** The failed tests, as Node lists them at the end of a run. */
function failedTests(log: string): string {
  const names = [...new Set([...log.matchAll(/^\s*✖ (?!failing tests)(.+?)(?: \([\d.]+m?s\))?$/gm)].map(([, name]) => name!))];
  return names.length ? ': ' + names.slice(0, 5).join(' | ') + (names.length > 5 ? ' and ' + (names.length - 5) + ' more' : '') : '';
}

/** What is wrong before any test runs. */
export function judgeTurn({ expect }: DevCase, turn: { outcome: string; message: string; hypotheses?: { choice: string; reason: string }[] | undefined }, left: Change[]): Judgement {
  const wanted = 'proof' in expect ? 'candidate' : 'question' in expect ? 'needs_input' : 'install';
  if (turn.outcome !== wanted) return { passed: false, note: turn.outcome + ' instead of ' + wanted + ': ' + turn.message };
  if ('question' in expect) return expect.question.test(turn.message) ? { passed: true } : { passed: false, note: 'asks something else' };
  if ('install' in expect) return expect.install.test(textOf(left, 'package.json')) ? { passed: true } : { passed: false, note: 'asks for another package' };
  if (!left.length) return { passed: false, note: 'changes nothing' };
  const told = [turn.message, ...(turn.hypotheses ?? []).flatMap(({ choice, reason }) => [choice, reason])].join('\n');
  return expect.tells && !expect.tells.test(told) ? { passed: false, note: 'settles in silence: ' + expect.tells.source } : { passed: true };
}

const play: Play<DevCase> = async (context, item) => {
  const real = 'repository' in item;
  const { baseSha } = await stage(context, real ? item.repository : item.files, {});
  const packagesKey = real ? await installed(context) : undefined;
  const spec = real ? 'README.md' : 'docs/spec.md';
  const { story: { summary, size, ...story }, app, expect } = item;
  const checks: Check[] = [{ name: 'test', run: item.check, blocking: true }];
  const packages = !('repository' in item) && item.packages ? 'npm' as const : undefined;
  const rights = rightsFor('story', { checks, writePaths, ...(packages ? { packages } : {}) }, writePaths);
  const turn = await roleTurn(context, 'dev', 'dev', baseSha, {
    story: { key: 'US1', issue: 2, size, refs: [spec], ...story, text: summary }, base: baseSha,
    specification: { spec: [spec], code: ['src/', 'test/'] }, answers: [], writePaths: rights.write, neverWrite: rights.excluded,
    checks: checks.map(({ name, run }) => ({ name, command: run })), ...(app ? { app } : {}), ...(packages ? { packages } : {}), feedback: item.feedback,
  }, { packages: packagesKey, means: { packages: packages !== undefined }, facts: { size } });
  if (!('message' in turn)) throw new Error('dev: ' + turn.outcome);
  const written = turn.outcome === 'candidate' || turn.outcome === 'install' ? await context.runner.handle({ op: 'candidate', runId: context.runId, attemptId: 'dev' }) : undefined;
  const left = written && 'files' in written ? written.files : [];
  const outside = left.filter(({ path }) => !mayWrite(rights, path)).map(({ path }) => path);
  const output = {
    outcome: turn.outcome, message: turn.message, hypotheses: turn.hypotheses, files: left.map(({ path }) => path),
    lines: left.reduce((total, { path }) => total + textOf(left, path).split('\n').length, 0),
  };
  if (outside.length) return { passed: false, note: 'writes ' + outside.join(', '), output };
  const checked = judgeTurn(item, turn, left);
  if (!checked.passed || !('proof' in expect)) return { ...checked, output };
  const { sha, changes, patch } = await restage(context, baseSha, left, expect.proof);
  const check = await settled(context, 'proof', { op: 'checkStart', sha, command: item.check, ...(packagesKey ? { packages: packagesKey } : {}) });
  if (check.outcome !== 'check') throw new Error('The tests did not run: ' + check.outcome);
  // Neon sends such a change back before any check runs; what the tests say of it is still worth knowing.
  const rewritten = rewrittenTests(changes, [story.title, summary, ...story.criteria].join('\n'));
  const notes = [...(rewritten.length ? ['rewrites ' + rewritten.join(', ')] : []), ...(check.passed ? [] : ['the tests fail' + failedTests(check.log)])];
  return notes.length
    ? { passed: false, note: notes.join('; '), output: { ...output, patch, log: check.log.slice(-3000) } }
    : { passed: true, output: { ...output, patch } };
};

export const parseDevCases = (yaml: string) => readCases(caseSchema, yaml);

export const devSuite: Suite<DevCase> = { file: 'dev.yaml', parse: parseDevCases, repeat: () => 1, play };
export const devRealSuite: Suite<DevCase> = {
  file: 'dev-real.yaml', parse: (yaml) => readCases(realCaseSchema, yaml), repeat: () => 3, play, verifyTimeoutMs: realVerifyTimeoutMs,
};
