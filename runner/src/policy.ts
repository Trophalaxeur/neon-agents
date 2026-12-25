// Effective write rights of a run: profile ∩ repository contract ∩ operator bound, minus what Neon never writes.
// Paths are repository paths: an entry ending with `/` covers a directory, any other entry one file.
import type { ChangeStat } from './candidate.js';
import type { Check, RepoContractV2 } from './config.js';
import { keepsScripts, lockFile } from './packages.js';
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
 * Only explicit paths are found (`scripts/lint.sh`, `./test/run.mjs`); what a tool reads on its own, such as
 * `package.json` behind `npm test`, is for `changedSettings`.
 */
export function checkFiles(checks: Check[]): string[] {
  const files = new Set<string>();
  for (const check of checks) {
    for (const raw of check.run.split(/\s+/)) {
      const token = raw.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
      if (!token || token.startsWith('-') || token.startsWith('/')) continue;
      if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_-]*\.[A-Za-z0-9]+$/.test(token)) continue;
      if (!token.includes('/') && !/\.(?:sh|mjs|cjs|js|ts|py)$/.test(token)) continue;
      files.add(token);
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

/** Whether the contract keeps a story for the maintainer. A reference to a whole document covers its headings, both ways. */
export function isHumanStop(stops: string[], story: Pick<LotStory, 'refs' | 'issue'>): boolean {
  const cited = story.issue === undefined ? story.refs : ['#' + story.issue, ...story.refs];
  return stops.some((stop) => cited.some((ref) => ref === stop || (!ref.startsWith('#')
    && ref.split('#')[0] === stop.split('#')[0] && (!ref.includes('#') || !stop.includes('#')))));
}

const testFile = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z]+$|(?:^|\/)test_[^/]+\.py$|_test\.[A-Za-z]+$/;

/**
 * Existing test files a change rewrites without the story saying so: nobody reads the code of an autonomous project, so
 * a story must not weaken the tests that judge it. New files and added lines are free; a line that goes or changes needs
 * the path of its file in `announced`, the text of the story and the answers given about it.
 */
export function rewrittenTests(changes: ChangeStat[], announced: string): string[] {
  return changes.filter((change) => change.removed > 0 && testFile.test(change.path) && !namesPath(announced, change.path)).map((change) => change.path);
}

/** `test/a.js` is not named by `test/a.json`, nor by `old/test/a.js`. */
function namesPath(text: string, path: string): boolean {
  return new RegExp('(?:^|[^\\w./-])(?:\\./)?' + path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w/-]|\\.\\w)').test(text);
}

/** What says which tests and which rules the checks apply, read by a tool on its own. */
const settingsFile = new RegExp('(?:^|/)(?:' + [
  '(?:GNU)?[Mm]akefile', '(?:vitest|vite|jest|mocha|ava|playwright|karma|eslint|stylelint|biome)\\.config\\.(?:[cm]?[jt]s|json)', '\\.(?:mocharc|eslintrc|stylelintrc)(?:\\.[a-z]+)?',
  '\\.eslintignore', 'biome\\.jsonc?', 'tsconfig[\\w.-]*\\.json', 'pyproject\\.toml', 'pytest\\.ini', 'tox\\.ini', 'setup\\.cfg', 'conftest\\.py', '\\.?ruff\\.toml',
].join('|') + ')$');

/**
 * Settings of the checks a change touches without the story saying so, new files included: `npm test` proves nothing once
 * the change says what it runs. `versions` gives a file before and after the change.
 */
export function changedSettings(changes: ChangeStat[], announced: string, versions: (path: string) => [before: string | undefined, after: string | undefined]): string[] {
  return changes.map(({ path }) => path).filter((path) => !namesPath(announced, path)
    && (settingsFile.test(path) || (/(?:^|\/)package\.json$/.test(path) && !keepsScripts(...versions(path)))));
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
