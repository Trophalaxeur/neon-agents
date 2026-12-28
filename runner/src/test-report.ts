// Which tests ran, as told by the JUnit report of a check. An exit code of 0 says that nothing failed, not that a test ran.
import { z } from 'zod';

const maxText = 300;
const maxTests = 5000;
/** What the tests of one check may take in a message of the worker and in the state, in bytes. */
const maxSize = 512 * 1024;
/** Suites inside one another. */
const maxDepth = 50;
export const maxReportFile = 16 * 1024 * 1024;

const reportedTest = z.strictObject({
  name: z.string().max(maxText),
  /** Relative to the repository, as the test runner tells it; not all of them do. */
  file: z.string().max(maxText).optional(),
  skipped: z.literal(true).optional(),
});
export type ReportedTest = z.infer<typeof reportedTest>;
/** The tests that passed and those that were skipped; the check is red for the others. */
export const testReport = z.union([z.array(reportedTest).max(maxTests), z.literal('too long')]);
export type TestReport = z.infer<typeof testReport>;

/** What a result says of a check that was asked for a report and wrote none. */
export const noReport = 'no report of its tests';

const tag = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
/** What holds no tag: comments, raw text, declarations. */
const passages = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>'], ['<!', '>']] as const;
const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decoded(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{1,8}));/gi, (all, decimal?: string, hexadecimal?: string, name?: string) => {
    if (name !== undefined) return entities[name] ?? all;
    const code = decimal === undefined ? parseInt(hexadecimal!, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

function attributesOf(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, double, single]) => [name!, decoded(double ?? single!).slice(0, maxText)]));
}

/** Where a test is written: `file` for Node.js, `classname` or the name of the suite for the others, `tests.test_shelf.TestShelf` for pytest. */
function fileOf({ file, classname }: Record<string, string>, suites: string[], root: string): string | undefined {
  const named = [file, classname, ...suites].find((name) => name !== undefined && /^[^\s<>]*\.(?:[cm]?[jt]sx?|py)$/.test(name));
  if (named !== undefined) return named.startsWith(root + '/') ? named.slice(root.length + 1) : named;
  const module = classname?.replace(/(?:\.[A-Z]\w*)+$/, '');
  return module !== undefined && /^(?:\w+\.)*(?:test_\w+|\w+_test)$/.test(module) ? module.replaceAll('.', '/') + '.py' : undefined;
}

/** The tests of a JUnit report written by a check that ran in `root`. Nothing for a report without any, or that cannot be read. */
export function readReport(xml: string, root: string): TestReport | undefined {
  const tests: ReportedTest[] = [];
  const suites: string[] = [];
  let open: { test: ReportedTest; failed: boolean } | undefined;
  let size = 0;
  const close = (): void => {
    // Node.js reports a file without any test as a test named after it: `test/helper.js`.
    // A test marked as to do may fail: it is reported as both, and proves nothing.
    if (open && (open.test.skipped || !open.failed) && open.test.name !== open.test.file) tests.push(open.test);
    open = undefined;
  };
  for (let at = xml.indexOf('<'); at >= 0; at = xml.indexOf('<', at)) {
    const passage = passages.find(([start]) => xml.startsWith(start, at));
    if (passage) {
      const end = xml.indexOf(passage[1], at + passage[0].length);
      if (end < 0) return undefined;
      at = end + passage[1].length;
      continue;
    }
    tag.lastIndex = at;
    const found = tag.exec(xml);
    if (!found) return undefined;
    at = tag.lastIndex;
    const [, closing, name, text, alone] = found;
    if (name === 'testsuite') {
      if (closing) suites.pop();
      else if (!alone && suites.push(attributesOf(text!).name ?? '') > maxDepth) return undefined;
    } else if (name === 'testcase') {
      if (!closing) {
        const attributes = attributesOf(text!);
        const file = fileOf(attributes, suites, root);
        const path = [...suites.filter((suite) => suite && suite !== file), attributes.name ?? ''].join(' > ').slice(0, maxText);
        open = { test: { name: path, ...(file === undefined ? {} : { file }) }, failed: false };
        size += Buffer.byteLength(JSON.stringify(open.test)) + 1;
        if (size > maxSize || tests.length >= maxTests) return 'too long';
      }
      if (closing || alone) close();
    } else if (open && !closing && name === 'skipped') open.test.skipped = true;
    else if (open && !closing && (name === 'failure' || name === 'error')) open.failed = true;
  }
  return size ? tests : undefined;
}

/** How a few tests are named to an agent or on GitHub. */
export function namedTests(tests: ReportedTest[]): string {
  const more = tests.length - 5;
  return tests.slice(0, 5).map(({ name, file }) => '"' + (name.length > 120 ? name.slice(0, 119) + '…' : name) + '"' + (file === undefined ? '' : ' (' + file + ')')).join(', ') + (more > 0 ? ' and ' + more + ' more' : '');
}

function exactName({ file, name }: ReportedTest): string {
  return (file ?? '') + '\0' + name;
}

/** The same test in two reports: a date, a duration, an identifier or a temporary path in its name changes each time. */
function steadyName({ file, name }: ReportedTest): string {
  return (file ?? '') + '\0' + name.replace(/\/(?:tmp|var\/folders)\/[^\s'"]+/g, '#').replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b(?=[a-z]*\d)[\da-f]{7,}\b/gi, '#').replace(/\d+/g, '#');
}

/** What is left on both sides once the tests that go by the same name are paired, each one once. */
function unpaired(some: ReportedTest[], others: ReportedTest[], nameOf: (test: ReportedTest) => string): [ReportedTest[], ReportedTest[]] {
  const waiting = new Map<string, ReportedTest[]>();
  for (const test of others) waiting.set(nameOf(test), [...(waiting.get(nameOf(test)) ?? []), test]);
  const left = some.filter((test) => !waiting.get(nameOf(test))?.pop());
  return [left, [...waiting.values()].flat()];
}

/** Those of `tests` that `others` does not have, as many times as they are there. */
function without(tests: ReportedTest[], others: ReportedTest[]): ReportedTest[] {
  return unpaired(...unpaired(tests, others, exactName), steadyName)[0];
}

/** What a change did to the tests: those that passed and do not any more, and the new ones that are skipped. */
export function comparedTests(before: ReportedTest[], after: ReportedTest[]): { lost: ReportedTest[]; skipped: ReportedTest[] } {
  const [ran, runs] = [before, after].map((tests) => tests.filter((test) => !test.skipped)) as [ReportedTest[], ReportedTest[]];
  // In a report of Node.js, a test that is given its first tests becomes a suite.
  const isSuite = (tests: ReportedTest[], { file, name }: ReportedTest): boolean => tests.some((test) => test.file === file && test.name.startsWith(name + ' > '));
  const lost = without(ran, runs).filter((test) => isSuite(before, test) || !isSuite(runs, test));
  return { lost, skipped: without(without(after.filter((test) => test.skipped), before.filter((test) => test.skipped)), lost) };
}
