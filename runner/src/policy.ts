// Effective write rights of a run: profile ∩ repository contract ∩ operator bound, minus what Neon never writes.
// Paths are repository paths: an entry ending with `/` covers a directory, any other entry one file.
import type { Check, RepoContractV2 } from './config.js';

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
 * `package.json` behind `npm test`, is not.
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

export function rightsFor(profile: Profile, contract: RepoContractV2, operatorWritePaths: string[]): Rights {
  const excluded = [...alwaysExcluded, ...checkFiles(contract.checks)];
  if (!writingProfiles.has(profile)) return { write: [], excluded };
  const write = intersectPaths(contract.writePaths, operatorWritePaths)
    .filter((entry) => !excluded.some((blocked) => covers(blocked, entry)));
  return { write, excluded };
}

export function mayWrite(rights: Rights, path: string): boolean {
  return rights.write.some((entry) => covers(entry, path)) && !rights.excluded.some((entry) => covers(entry, path));
}
