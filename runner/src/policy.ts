// Effective write rights of a run: profile ∩ repository contract ∩ operator bound, minus what Neon never writes.
// Paths are repository paths: an entry ending with `/` covers a directory, any other entry one file.
import type { ChangeStat } from './candidate.js';
import type { Check, RepoContractV2 } from './config.js';
import { changedRuns, lockFile, scriptsOf } from './packages.js';
import { replacersIn, silencersIn } from './silenced.js';
import type { LotStory } from './state.js';
import { comparedTests, type ReportedTest } from './test-report.js';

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

/** The whole command of a check, with what writes the report of its tests: options at its end, or variables for all of it, `NODE_OPTIONS=…`. */
export function commandOf({ run, report }: Pick<Check, 'run' | 'report'>): string {
  if (!report) return run;
  return /^\w+=/.test(report) ? 'export ' + report + '; ' + run : run + ' ' + report;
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
    for (const raw of commandOf(check).split(/\s+|([;&|()])/).filter(Boolean)) {
      if (/^[;&|()]$/.test(raw)) {
        before = '';
        continue;
      }
      // The value of an option or of a variable is a file too: `--import=./test/setup.mjs`, `NODE_OPTIONS="--import=./test/setup.mjs"`.
      const token = raw.replace(/^(?:['"]?[\w-]+=)+/, '').replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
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

/**
 * Test files where added lines stop or skip tests, or put something else in the place of the code an existing file tests:
 * the tests stay green and prove nothing. A new file may replace what it needs, and nothing more.
 */
export function silencedTests(changes: ChangeStat[], announced: string, versions: Versions): string[] {
  return changes.map(({ path }) => path).filter((path) => {
    if (!testFile.test(path) || !testCode.test(path) || namesPath(announced, path)) return false;
    const [before, after] = versions(path);
    const python = path.endsWith('.py');
    const more = (count: (text: string, python: boolean) => number) => count(after ?? '', python) > count(before ?? '', python);
    return more(silencersIn) || (before !== undefined && more(replacersIn));
  });
}

/** The tests that passed before a change and do not any more, and the new ones it skips, unless the story names their file. */
export function lostTests(before: ReportedTest[], after: ReportedTest[], changes: ChangeStat[], announced: string): { lost: ReportedTest[]; skipped: ReportedTest[] } {
  const allowed = changes.map(({ path }) => path).filter((path) => testFile.test(path) && namesPath(announced, path));
  // Some test runners tell a path from their own folder, or none.
  const unannounced = ({ file }: ReportedTest) => !allowed.some((path) => file === undefined || path === file || path.endsWith('/' + file)) && !(file !== undefined && namesPath(announced, file));
  const { lost, skipped } = comparedTests(before, after);
  return { lost: lost.filter(unannounced), skipped: skipped.filter(unannounced) };
}

/** What says which tests and which rules the checks apply, read by a tool on its own. */
const settingsFile = new RegExp('(?:^|/)(?:' + [
  '(?:GNU)?[Mm]akefile', '[\\w.-]+\\.mk', '(?:vitest|vite|jest|mocha|ava|playwright|cypress|eslint|stylelint|biome|babel|prettier)\\.config\\.(?:[cm]?[jt]s|json)', 'karma\\.conf(?:ig)?\\.[cm]?[jt]s', 'vitest\\.workspace\\.\\w+',
  '(?:vitest|jest)\\.setup\\.[cm]?[jt]sx?', '\\.(?:mocharc|eslintrc|stylelintrc|babelrc|nycrc|c8rc|prettierrc)(?:\\.[a-z]+)?', '\\.(?:eslint|prettier)ignore', 'biome\\.jsonc?', 'tsconfig[\\w.-]*\\.json',
  'pyproject\\.toml', 'pytest\\.ini', 'tox\\.ini', 'setup\\.cfg', 'conftest\\.py', '\\.?ruff\\.toml',
].join('|') + ')$');

/** The words of a path that is about tests or checks: `runtests`, `test1`, `testHarness`, `typecheck`, but not `latest`, `testimonials`, `checkout` or `checklist`. */
const ofTests = /^(?:tests?(?!imon|ament|if)\w*|\w*(?<!^(?:la|con|pro|at|de|fas|grea|shor|back))tests?\d*|\w*(?<!^open)specs?|(?:run|pre|all|self|type)?check(?!s?(?:outs?(?!dated|put)|ups?(?!date|grade)|marks?(?!down)|list|ing?s?$|ed$|ers?$|erboard|box|point|sum|mate|book|room))\w*|(?:run|pre|all|es|style)?lint(?!el)\w*|verify\w*|e2e)$/i;

/** The application itself, which a script may build or start: every story changes it. What runs the tests is not part of it, wherever it is kept. */
function isApplication(path: string): boolean {
  const folders = path.split('/');
  const file = folders.pop()!;
  const home = folders.findIndex((name) => /^(?:src|lib|app)$/i.test(name));
  // The plugin is what the project makes; `eslint/run.js` runs the linter.
  const wordsOf = (name: string) => name.replace(/^eslint-plugin/i, '').split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/);
  return home >= 0 && !folders.slice(0, home).some((name) => /^(?:scripts?|tools?)$/i.test(name))
    && ![...folders, file].flatMap(wordsOf).some((word) => ofTests.test(word)) && !/^run(?:ner|all)?$/i.test(wordsOf(file)[0]!);
}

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
    : settingsFile.test(path) || (called.has(path) && !isApplication(path)) ? [path] : []).filter((name) => !namesPath(announced, name));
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
