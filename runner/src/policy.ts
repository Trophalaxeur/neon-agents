// Effective write rights of a run: profile ∩ repository contract ∩ operator bound, minus what Neon never writes.
// Paths are repository paths: an entry ending with `/` covers a directory, any other entry one file.
import type { ChangeStat } from './candidate.js';
import type { Check, RepoContractV2 } from './config.js';
import { changedRuns, lockFile, scriptsOf } from './packages.js';
import type { LotStory } from './state.js';

export type Profile = 'prepare-backlog' | 'fix' | 'story';

export interface Rights {
  /** Paths the run may write; empty for a read-only profile. */
  write: string[];
  /** Paths it may never write, whatever `write` says. */
  excluded: string[];
}

/** The repository contract and CI (`.neon/`, `.github/`) are never written by Neon. */
export const alwaysExcluded = ['.neon/', '.github/'];

const writingProfiles: ReadonlySet<Profile> = new Set(['fix', 'story']);

export function covers(entry: string, path: string): boolean {
  return entry.endsWith('/') ? path.startsWith(entry) : path === entry;
}

/** The paths both sides allow: for two nested entries, the narrower one. */
export function intersectPaths(left: string[], right: string[]): string[] {
  const result = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      if (covers(a, b)) result.add(b);
      else if (covers(b, a)) result.add(a);
    }
  }
  return [...result].filter((entry) => ![...result].some((other) => other !== entry && covers(other, entry))).sort();
}

/**
 * Repository files named in the checks' command lines: a check must not be weakened by the change it judges.
 * Only explicit paths are found (`scripts/lint.sh`, `./test/run.mjs`), without extension where a command is expected, since
 * `test/unit` elsewhere is a folder. What a tool reads on its own, such as `package.json` behind `npm test`, is for `changedSettings`.
 */
export function checkFiles(checks: Check[]): string[] {
  const files = new Set<string>();
  for (const check of checks) {
    let folder = '';
    let before = '';
    for (const raw of check.run.split(/\s+|([;&|()])/).filter(Boolean)) {
      if (/^[;&|()]$/.test(raw)) {
        before = '';
        continue;
      }
      // The value of an option or of a variable is a file too: `--import=./test/setup.mjs`.
      const token = raw.replace(/^(?:[\w-]+=)+/, '').replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
      if (!token || token.startsWith('-')) continue;
      const entered = before === 'cd';
      const file = /\.[A-Za-z0-9]+$/.test(token) ? token.includes('/') || /\.(?:sh|mjs|cjs|js|ts|py)$/.test(token)
        : raw.includes('/') && (!before || /^(?:ba|da|z)?sh$/.test(before));
      before = token;
      if (token.startsWith('/')) continue;
      if (entered) folder += token.replace(/\/*$/, '/');
      if (entered || !file || !/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9]+)?$/.test(token)) continue;
      // A `cd` may last until the end or not: both places count.
      files.add(token).add(folder + token);
    }
  }
  return [...files].sort();
}

export function rightsFor(profile: Profile, contract: Pick<RepoContractV2, 'checks' | 'packages' | 'writePaths'>, operatorWritePaths: string[]): Rights {
  const excluded = [...alwaysExcluded, ...checkFiles(contract.checks), ...(contract.packages ? [lockFile] : [])];
  if (!writingProfiles.has(profile)) return { write: [], excluded };
  const write = intersectPaths(contract.writePaths, operatorWritePaths)
    .filter((entry) => !excluded.some((blocked) => covers(blocked, entry)));
  return { write, excluded };
}

export function mayWrite(rights: Rights, path: string): boolean {
  return rights.write.some((entry) => covers(entry, path)) && !rights.excluded.some((entry) => covers(entry, path));
}

/** A cited place: the path, and the letters of its heading, which a document and a link write differently. */
function placeOf(ref: string): { path: string; heading: string } {
  const [path, ...heading] = ref.split('#');
  return { path: path!.replace(/\/+$/, ''), heading: heading.join('#').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') };
}

/** Whether the contract keeps a story for the maintainer. A reference to a whole document or folder covers what is in it, both ways. */
export function isHumanStop(stops: string[], story: Pick<LotStory, 'refs' | 'issue'>): boolean {
  const cited = story.issue === undefined ? story.refs : ['#' + story.issue, ...story.refs];
  return stops.some((stop) => cited.some((ref) => {
    if (stop.startsWith('#') || ref.startsWith('#')) return ref === stop;
    const [a, b] = [placeOf(stop), placeOf(ref)];
    if (a.path !== b.path) return a.path.startsWith(b.path + '/') || b.path.startsWith(a.path + '/');
    return !a.heading || !b.heading || a.heading === b.heading;
  }));
}

/** The names test runners look for on their own, `node --test` first, and the snapshots their tests compare with. */
const testFile = /(?:^|\/)(?:tests?|__tests__|spec)\/|[._]test\.[A-Za-z]+$|\.(?:spec|cy)\.[A-Za-z]+$|(?:^|\/)(?:[^/]+-test|test(?:-[^/]+)?)\.[cm]?[jt]s$|(?:^|\/)test_[^/]+\.py$|\.snap$/;

/**
 * Existing test files a change rewrites without the story saying so: nobody reads the code of an autonomous project, so
 * a story must not weaken the tests that judge it. New files and added lines are free; a line that goes or changes needs
 * the path of its file in `announced`, the text of the story and the answers given about it.
 */
export function rewrittenTests(changes: ChangeStat[], announced: string): string[] {
  return changes.filter((change) => change.removed > 0 && testFile.test(change.path) && !namesPath(announced, change.path)).map((change) => change.path);
}

/** `test/a.js` is not named by `test/a.json`, nor by `old/test/a.js`; nor the entry `package.json#scripts.test` by `package.json#scripts.test:unit`. */
function namesPath(text: string, path: string): boolean {
  return new RegExp('(?:^|[^\\w./-])(?:\\./)?' + path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w/-]|\\.\\w' + (path.includes('#') ? '|:\\w' : '') + ')').test(text);
}

/** A file before and after the change. */
type Versions = (path: string) => [before: string | undefined, after: string | undefined];

const testCode = /\.(?:[cm]?[jt]sx?|py)$/;
/** What test runners call a test or a group, and longer names such as `dbTest`. */
const testCall = String.raw`(?<![\w$])(?:(?:\w+_)?test|\w+Test|(?:\w+_)?describe|\w+Describe|it|\w+It|suite|specify|QUnit)(?:\.\w+)*`;
const silencer = new RegExp([
  String.raw`\b(?:process|sys)\.exit\s*\(`, String.raw`\bos\._exit\s*\(`,
  // Whatever follows: `it.skip.each(…)`, `const later = test.skip`. An application has its own `query.skip(10)` and `board.todo('buy')`.
  testCall + String.raw`\.(?:only|skip(?:If|Unless)?|runIf|todo|fails|failing|fixme)\b`, String.raw`(?<![\w$.])(?:t|ctx|context|this)\.(?:skip|todo)\s*\(`, String.raw`(?<![\w$.])context\.only\s*[.(]`,
  String.raw`(?<![\w$.])(?:x(?:it|test|describe|context)|f(?:test|describe|context))\s*[.(]`, String.raw`(?<![\w$.])fit\.each\b`,
  String.raw`\b(?:mark|pytest)\.(?:skip|xfail|importorskip)`, String.raw`\bself\.skipTest\b`, String.raw`@(?:\w+\.)*(?:skip(?:If|Unless)?|expectedFailure)\b`,
  // Options kept for the tests of another file. Elsewhere `skip: 20` is a page of results and `todo: 'Buy milk'` an entry of a list.
  String.raw`[{,]\s*['"]?(?:only|skip|todo)['"]?\s*:\s*(?:true\b|!|process\.)`,
].join('|'), 'g');
const replacer = /\b(?:vi|jest)\.(?:mock|doMock|unstable_mockModule)\s*[<(]|\bmock\.module\s*\(/g;

/** Comments, regular expressions, strings: whichever starts first holds the marks of the others. */
const notCode = new RegExp([
  /\/\/.*|\/\*[\s\S]*?\*\//, /(?<=(?:^|[(,=:[!&|?{;+]|=>|\breturn)\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//,
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/,
].map(({ source }) => source).join('|'), 'g');

/** The code of a test without its comments and what its strings hold: a program given to `node -e` stops itself, not the tests. */
function codeOf(text: string): string {
  return text.replace(notCode, (found) => /^\//.test(found) ? '' : /^.(?:only|skip|todo|fails).$/.test(found) ? found : found.slice(0, 1).repeat(2));
}

/** The parts between the brackets that open at `start`, and where these close, in what `codeOf` returns. */
function partsOf(code: string, start: number): { parts: string[]; end: number } {
  const parts: string[] = [];
  let [from, depth, at] = [start + 1, 0, start + 1];
  for (; at < code.length; at++) {
    if ('([{'.includes(code[at]!)) depth++;
    else if (')]}'.includes(code[at]!) && depth-- === 0) break;
    else if (code[at] === ',' && depth === 0) {
      parts.push(code.slice(from, at).trim());
      from = at + 1;
    }
  }
  return { parts: [...parts, code.slice(from, at).trim()], end: at + 1 };
}

/** Whether the options of a test, in the call or in a variable it names, skip it or stop the others. */
function silences(code: string, argument: string): boolean {
  if (/^[\w$]+$/.test(argument)) {
    const named = new RegExp('\\b(?:const|let|var)\\s+' + argument.replaceAll('$', '\\$') + '(?![\\w$])[^=;]*=\\s*(?=\\{)', 'g');
    return [...code.matchAll(named)].some(({ 0: text, index }) => silences(code, code.slice(index + text.length)));
  }
  return argument.startsWith('{') && partsOf(argument, 0).parts.some((part) => /^['"]?(?:only|skip|todo|fails)['"]?\s*(?:$|:(?!\s*(?:false|0|null|undefined)$))/.test(part));
}

const callOf = new RegExp('(' + testCall + String.raw`|(?<![\w$.])fit)(?=\s*(?:\(|\x60))`, 'g');

/** How many calls of a test skip it or stop the others by what they are given: options, or a function that skips through its own context. */
function silencedCalls(code: string): number {
  return [...code.matchAll(callOf)].filter(({ 0: name, index }) => {
    // `test.each(rows)(title, run)` holds two lists of arguments.
    const lists: string[][] = [];
    const opening = /(?:\s|``)*\(/y;
    opening.lastIndex = index + name.length;
    while (opening.test(code)) {
      const { parts, end } = partsOf(code, opening.lastIndex - 1);
      lists.push(parts);
      opening.lastIndex = end;
    }
    if (name === 'fit') return lists.some(([title, ...others]) => /^['"`]/.test(title!) || others.some((part) => /^(?:async\b|function\b|\(\s*\)\s*=>)/.test(part)));
    return lists.flat().some((argument) => {
      const context = name.endsWith('.each') ? undefined : /^(?:async\s+)?(?:function\b\s*\w*\s*)?\(?\s*([\w$]+)/.exec(argument)?.[1];
      return silences(code, argument) || (context !== undefined && new RegExp('(?<![\\w$.])' + context.replaceAll('$', '\\$') + '\\.(?:skip|todo)\\s*\\(').test(argument));
    });
  }).length;
}

/**
 * Test files where added lines stop or skip tests, or put something else in the place of the code an existing file tests:
 * the tests stay green and prove nothing. A new file may replace what it needs, and nothing more.
 */
export function silencedTests(changes: ChangeStat[], announced: string, versions: Versions): string[] {
  const count = (code: string, pattern: RegExp) => code.match(pattern)?.length ?? 0;
  return changes.map(({ path }) => path).filter((path) => {
    if (!testFile.test(path) || !testCode.test(path) || namesPath(announced, path)) return false;
    const [before, after] = versions(path);
    const [was, is] = [codeOf(before ?? ''), codeOf(after ?? '')];
    return count(is, silencer) > count(was, silencer) || silencedCalls(is) > silencedCalls(was) || (before !== undefined && count(is, replacer) > count(was, replacer));
  });
}

/** What says which tests and which rules the checks apply, read by a tool on its own. */
const settingsFile = new RegExp('(?:^|/)(?:' + [
  '(?:GNU)?[Mm]akefile', '[\\w.-]+\\.mk', '(?:vitest|vite|jest|mocha|ava|playwright|cypress|eslint|stylelint|biome|babel|prettier)\\.config\\.(?:[cm]?[jt]s|json)', 'karma\\.conf(?:ig)?\\.[cm]?[jt]s', 'vitest\\.workspace\\.\\w+',
  '(?:vitest|jest)\\.setup\\.[cm]?[jt]sx?', '\\.(?:mocharc|eslintrc|stylelintrc|babelrc|nycrc|c8rc|prettierrc)(?:\\.[a-z]+)?', '\\.(?:eslint|prettier)ignore', 'biome\\.jsonc?', 'tsconfig[\\w.-]*\\.json',
  'pyproject\\.toml', 'pytest\\.ini', 'tox\\.ini', 'setup\\.cfg', 'conftest\\.py', '\\.?ruff\\.toml',
].join('|') + ')$');

/** The application itself, which a script may build or start: every story changes it. What runs the tests is not part of it, wherever it is kept. */
const application = /^(?!.*(?:test|spec|check|lint|verify|e2e|(?:^|\/)(?:scripts?|tools?)\/|\/run(?:ner|all)?[-_.][^/]*$))(?:.*\/)?(?:src|lib|app)\//i;

/** The commands a check runs, through the scripts of the manifest it names, whatever calls them: `npm run --silent unit`, `node --run unit`, `run-s unit`. */
function commandsOf(run: string, scripts: Record<string, string>, seen = new Set<string>()): string[] {
  const called = run.split(/[\s;&|()'"]+/).filter((word) => word !== 'run').map((name) => name === 't' ? 'test' : name);
  return [run, ...called.flatMap((name) => ['pre' + name, name, 'post' + name]).flatMap((name) => {
    if (!Object.hasOwn(scripts, name) || seen.has(name)) return [];
    seen.add(name);
    return commandsOf(scripts[name]!, scripts, seen);
  })];
}

/**
 * What a change touches of the checks without the story saying so, new files included: `npm test` proves nothing once the
 * change says what it runs. A manifest is named with the entry, as `package.json#scripts.test`: a story that adds a
 * package names the file, and announces nothing about its scripts.
 */
export function changedSettings(changes: ChangeStat[], announced: string, versions: Versions, checks: Check[]): string[] {
  const scripts = scriptsOf(versions('package.json')[0]);
  const called = new Set(checkFiles(checks.flatMap((check) => commandsOf(check.run, scripts).map((run) => ({ ...check, run })))));
  return changes.flatMap(({ path }) => /(?:^|\/)package\.json$/.test(path) ? changedRuns(...versions(path)).map((entry) => path + '#' + entry)
    : settingsFile.test(path) || (called.has(path) && !application.test(path)) ? [path] : []).filter((name) => !namesPath(announced, name));
}

const lockFiles = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum)$/;
const dependencyManifest = /(?:^|\/)(?:package\.json|pnpm-workspace\.yaml|requirements[\w.-]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod)$/;
const serviceManifest = /(?:^|\/)(?:(?:Docker|Container)file[\w.-]*|(?:docker-)?compose[\w.-]*\.ya?ml|[\w.@-]+\.service)$/;
/** Files and changed lines a story of each size is expected to stay within. */
const expectedChange = { S: { files: 8, lines: 400 }, M: { files: 16, lines: 1000 }, L: { files: 30, lines: 2500 } } as const;

/** Rules that send a change to the proportionality review: something the approved story never announced. */
export function reviewRules(story: Pick<LotStory, 'size' | 'introduces'>, changes: ChangeStat[]): string[] {
  const written = changes.filter((change) => !lockFiles.test(change.path));
  const touches = (pattern: RegExp) => changes.some((change) => pattern.test(change.path));
  const bound = expectedChange[story.size];
  const rules: string[] = [];
  if (touches(dependencyManifest) && !story.introduces.includes('dependency')) rules.push('unannounced-dependency');
  if (touches(serviceManifest) && !story.introduces.includes('service')) rules.push('unannounced-service');
  if (written.length > bound.files || written.reduce((total, change) => total + change.lines, 0) > bound.lines) rules.push('wide-change');
  return rules;
}
