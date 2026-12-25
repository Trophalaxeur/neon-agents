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
const settingsSchema = z.looseObject({ scripts: names });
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

/** Tools of the checks that keep their settings in the manifest. */
const toolFields = ['jest', 'mocha', 'ava', 'c8', 'nyc', 'eslintConfig', 'eslintIgnore', 'stylelint'];

/** Whether the scripts a manifest had still do the same thing, with the same settings for the tools. A new script is free. */
export function keepsScripts(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined) return true;
  const [was, now] = [before, after ?? ''].map((text) => settingsSchema.safeParse(decoded(text)).data);
  if (!was || !now) return false;
  const scripts = Object.keys(was.scripts ?? {}).flatMap((name) => ['pre' + name, name, 'post' + name]);
  return scripts.every((name) => was.scripts?.[name] === now.scripts?.[name]) && toolFields.every((field) => isDeepStrictEqual(was[field], now[field]));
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
