import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { backupState } from '../src/backup.js';
import { State } from '../src/state.js';

const at = Date.parse('2027-01-04T08:00:00.250Z');
const hour = 3_600_000;

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'neon-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { statePath: join(dir, 'state.sqlite'), copies: join(dir, 'backups') };
}

test('a copy of a state in use holds its last write in one file, and only the latest copies are kept', async (t) => {
  const { statePath, copies } = workspace(t);
  const state = new State(statePath);
  t.after(() => state.close());
  for (const index of [0, 1, 2]) {
    state.appendEvent({ type: 'control.paused', at, actor: 'operator', data: { index } });
    const report = await backupState(statePath, copies, 2, at + index * hour);
    assert.equal(report.removed, index === 2 ? 1 : 0);
  }
  assert.deepEqual(readdirSync(copies).sort(), ['state-20270104T090000Z.sqlite3', 'state-20270104T100000Z.sqlite3']);
  const restored = new State(join(copies, 'state-20270104T100000Z.sqlite3'), { readOnly: true });
  assert.deepEqual(restored.listEvents().map((event) => event.data.index), [0, 1, 2]);
  restored.close();
});

test('a failed copy keeps the earlier ones and files it did not write', async (t) => {
  const { statePath, copies } = workspace(t);
  const state = new State(statePath);
  await backupState(statePath, copies, 1, at);
  state.close();
  writeFileSync(join(copies, 'notes.txt'), 'mine');
  writeFileSync(statePath, 'not a database');
  await assert.rejects(backupState(statePath, copies, 1, at + hour));
  assert.deepEqual(readdirSync(copies).filter((name) => !name.endsWith('.partial')).sort(), ['notes.txt', 'state-20270104T080000Z.sqlite3']);
});
