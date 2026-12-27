// The npm packages of a project: the two files that name them, and what a lock file says. `worker/install.ts` installs
// them, in a container of its own.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const manifestFile = 'package.json';
/** Written by Neon only, from the manifest: agents have no network, so theirs could only be made up. */
export const lockFile = 'package-lock.json';

/** Names what one pair of files installs. */
export const packagesKey = z.string().regex(/^[a-f0-9]{64}$/);

export function keyOf(manifest: string, lock: string): string {
  return createHash('sha256').update(manifest + '\0' + lock).digest('hex');
}

const names = z.record(z.string(), z.string()).optional();
const manifestSchema = z.looseObject({ dependencies: names, devDependencies: names, optionalDependencies: names, peerDependencies: names });
const settingsSchema = z.looseObject({ scripts: names, devDependencies: names });
const lockSchema = z.looseObject({
  packages: z.record(z.string(), z.looseObject({ version: z.string().optional(), license: z.unknown().optional(), dependencies: names, devDependencies: names, optionalDependencies: names })),
});

function decoded(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether a manifest names a package. One that cannot be read says yes: npm then tells what is wrong with it. */
export function namesPackages(manifest: string): boolean {
  const parsed = manifestSchema.safeParse(decoded(manifest));
  return !parsed.success || [parsed.data.dependencies, parsed.data.devDependencies, parsed.data.optionalDependencies, parsed.data.peerDependencies].some((group) => group && Object.keys(group).length > 0);
}

/** Tools of the checks that keep their settings in the manifest, and what puts another package in the place of one of theirs. */
const toolFields = ['overrides', 'jest', 'mocha', 'ava', 'c8', 'nyc', 'eslintConfig', 'eslintIgnore', 'stylelint', 'babel', 'prettier', 'standard', 'xo', 'config'];

/**
 * What a manifest had and that decides what its scripts run, once it is not the same any more, as `scripts.test` or `jest`:
 * a script, the settings or the version of a tool, where an import leads. What is new is free, except settings.
 */
export function changedRuns(before: string | undefined, after: string | undefined): string[] {
  if (before === undefined) return [];
  const [was, now] = [before, after ?? ''].map((text) => settingsSchema.safeParse(decoded(text)).data);
  if (!was || !now) return ['scripts'];
  const entries = (field: 'scripts' | 'devDependencies' | 'imports' | 'exports', names = (name: string) => [name]) => {
    if (was[field] === undefined) return [];
    const [had, has] = [was[field], now[field]].map((value) => typeof value === 'object' && value !== null ? value as Record<string, unknown> : { '': value });
    return Object.keys(had!).flatMap(names).filter((name) => !isDeepStrictEqual(had![name], has![name])).map((name) => name ? field + '.' + name : field);
  };
  return [
    ...entries('scripts', (name) => ['pre' + name, name, 'post' + name]), ...entries('devDependencies'), ...entries('imports'), ...entries('exports'),
    ...toolFields.filter((field) => !isDeepStrictEqual(was[field], now[field])),
  ];
}

/** The package that stands behind each name, for `"mocha": "npm:something-else@1.0.0"`. */
function aliasesOf(manifest: string | undefined): Record<string, string> {
  const { dependencies, devDependencies, optionalDependencies } = manifestSchema.safeParse(decoded(manifest ?? '')).data ?? {};
  return Object.fromEntries(Object.entries({ ...dependencies, ...devDependencies, ...optionalDependencies }).flatMap(([name, wanted]) => {
    const target = /^npm:(@?[^@]+)/.exec(wanted)?.[1];
    return target ? [[name, target]] : [];
  }));
}

/** Names a change puts on another package than their own: a reader sees one package, and the project runs another one. */
export function newAliases(before: string | undefined, after: string | undefined): string[] {
  const had = aliasesOf(before);
  return Object.entries(aliasesOf(after)).filter(([name, target]) => had[name] !== target).map(([name]) => name);
}

/** The scripts of a manifest, by name. */
export function scriptsOf(manifest: string | undefined): Record<string, string> {
  return settingsSchema.safeParse(decoded(manifest ?? '')).data?.scripts ?? {};
}

/** The packages a project asks for by itself, as `d3 7.9.0 (ISC)`; those they bring along are left out. */
export function directPackages(lock: string | undefined): string[] {
  const parsed = lockSchema.safeParse(decoded(lock ?? ''));
  if (!parsed.success) return [];
  const { packages } = parsed.data;
  const root = packages[''];
  return Object.keys({ ...root?.dependencies, ...root?.devDependencies, ...root?.optionalDependencies }).sort().map((name) => {
    const { version, license } = packages['node_modules/' + name] ?? {};
    return name + ' ' + (version ?? '?') + ' (' + (typeof license === 'string' ? license : 'no license named') + ')';
  });
}
