// The cases of the `dev` role: a story to write for real. The change is then judged by tests the agent never saw, laid over it
// beside those of the repository, and run where Neon runs the checks. Played by `neon eval dev`.
import { z } from 'zod';
import { caseId, files, pattern, readCases, restage, roleTurn, settled, stage, text, type Judgement, type Play, type Suite } from './bench.js';
import type { Check } from './config.js';
import { appSchema } from './look.js';
import { storyDraft } from './outputs.js';
import { mayWrite, rightsFor } from './policy.js';
import type { Change } from './worker/protocol.js';

const caseSchema = z.strictObject({
  id: caseId,
  title: text,
  files,
  story: storyDraft.pick({ title: true, summary: true, criteria: true }).extend({ size: storyDraft.shape.size.default('S') }),
  app: appSchema.optional(),
  /** `files` hold a first version that came back: what its checks or its reviews said, each line named after one of them. */
  feedback: z.array(text).default([]),
  /** The project may use packages of npm. */
  packages: z.boolean().default(false),
  /** The one check of the project; it runs the hidden tests too. */
  check: text.default('node --test'),
  expect: z.union([
    /** Finished: the hidden tests pass, and the choice the story left open is told. */
    z.strictObject({ proof: files, tells: pattern.optional() }),
    z.strictObject({ question: pattern }),
    /** Asks for a package its manifest names. */
    z.strictObject({ install: pattern }),
  ]),
});

export type DevCase = z.output<typeof caseSchema>;

const writePaths = ['src/', 'public/', 'test/', 'docs/', 'package.json', 'README.md'];

const textOf = (left: Change[], path: string) => Buffer.from(left.find((change) => change.path === path)?.content ?? '', 'base64').toString();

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
  const { baseSha } = await stage(context, item.files, {});
  const { story: { summary, size, ...story }, app, expect } = item;
  const checks: Check[] = [{ name: 'test', run: item.check, blocking: true }];
  const packages = item.packages ? 'npm' as const : undefined;
  const rights = rightsFor('story', { checks, writePaths, ...(packages ? { packages } : {}) }, writePaths);
  const turn = await roleTurn(context, 'dev', 'dev', baseSha, {
    story: { key: 'US1', issue: 2, size, refs: ['docs/spec.md'], ...story, text: summary }, base: baseSha,
    specification: { spec: ['docs/spec.md'], code: ['src/', 'test/'] }, answers: [], writePaths: rights.write, neverWrite: rights.excluded,
    checks: checks.map(({ name, run }) => ({ name, command: run })), ...(app ? { app } : {}), ...(packages ? { packages } : {}), feedback: item.feedback,
  }, { means: { packages: item.packages }, facts: { size } });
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
  // The tests of the repository come back as they were: rewriting one proves nothing.
  const known = Object.fromEntries(Object.entries(item.files).filter(([path]) => path.startsWith('test/')));
  const sha = await restage(context, baseSha, left, { ...known, ...expect.proof });
  const check = await settled(context, 'proof', { op: 'checkStart', sha, command: item.check });
  if (check.outcome !== 'check') throw new Error('The tests did not run: ' + check.outcome);
  return check.passed ? { passed: true, output } : { passed: false, note: 'the tests fail', output: { ...output, log: check.log.slice(-3000) } };
};

export const parseDevCases = (yaml: string) => readCases(caseSchema, yaml);

export const devSuite: Suite<DevCase> = { file: 'dev.yaml', parse: parseDevCases, repeat: () => 1, play };
