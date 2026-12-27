// Copies of the controller state, taken beside a running controller and usable as they are: one self-contained file each.
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const copyPattern = /^state-\d{8}T\d{6}Z\.sqlite3$/;

export interface BackupReport {
  file: string;
  bytes: number;
  removed: number;
}

/** A copy takes its final name only once its integrity is checked; then all but the `keep` latest copies are removed. */
export async function backupState(statePath: string, directory: string, keep: number, at: number): Promise<BackupReport> {
  mkdirSync(directory, { recursive: true, mode: 0o750 });
  const file = join(directory, 'state-' + new Date(at).toISOString().replace(/\.\d+|[-:]/g, '') + '.sqlite3');
  const partial = file + '.partial';
  rmSync(partial, { force: true });
  const source = new DatabaseSync(statePath, { readOnly: true, timeout: 5000 });
  try {
    await backup(source, partial);
  } finally {
    source.close();
  }
  const copy = new DatabaseSync(partial);
  try {
    // The copy inherits the write-ahead mode, which would leave two more files beside it.
    copy.exec('PRAGMA journal_mode = DELETE;');
    const verdict = copy.prepare('PRAGMA integrity_check').get()?.integrity_check;
    if (verdict !== 'ok') throw new Error('The copy of the Neon state is damaged: ' + String(verdict));
  } finally {
    copy.close();
  }
  renameSync(partial, file);
  const outdated = readdirSync(directory).filter((name) => copyPattern.test(name)).sort().slice(0, -keep);
  for (const name of outdated) rmSync(join(directory, name));
  return { file, bytes: statSync(file).size, removed: outdated.length };
}
