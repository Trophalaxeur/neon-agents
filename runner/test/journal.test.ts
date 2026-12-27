import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { escapeHtml, redact, redactValue } from '../src/redact.js'
import { State, stateMigrations, type Run } from '../src/state.js'

const run: Run = {
  runId: 'run-1', repoId: 7, issueNumber: 21, profile: 'poc-docs', stage: 'dev', status: 'queued',
  baseRef: 'main', branch: 'neon/issue-21', brief: { title: 'Title', body: 'Body' }, createdAt: 2000, updatedAt: 2000,
}

function database(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'neon-journal-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return join(directory, 'state.sqlite3')
}

test('events are append-only, ordered per run and idempotent by source key', (t) => {
  const state = new State(database(t))
  t.after(() => state.close())
  state.initRepo(run.repoId, 1000)
  state.addRun(run)
  const admitted = state.appendEvent({
    type: 'run.admitted', at: 2000, actor: 'github:17', repoId: 7, issueNumber: 21, runId: 'run-1',
    sourceKey: 'comment:7:57', data: { commentId: 57 },
  })
  const replay = state.appendEvent({
    type: 'run.admitted', at: 9000, actor: 'github:17', repoId: 7, issueNumber: 21, runId: 'run-1', sourceKey: 'comment:7:57',
  })
  assert.equal(replay.eventId, admitted.eventId)
  state.appendEvent({ type: 'step.started', at: 2100, actor: 'controller', repoId: 7, issueNumber: 21, runId: 'run-1', stepId: 'dev' })
  state.appendEvent({ type: 'gate.decided', at: 2200, actor: 'controller', repoId: 7, issueNumber: 21, data: { verdict: 'refused' } })
  assert.deepEqual(state.listEvents({ runId: 'run-1' }).map((event) => [event.seq, event.type]), [[1, 'run.admitted'], [2, 'step.started']])
  assert.deepEqual(state.listEvents({ runless: true }).map((event) => event.seq), [1])
  assert.equal(state.listEvents({ repoId: 7, issueNumber: 21 }).length, 3)
  // An event written in a rolled-back transaction disappears with the transition it described.
  assert.throws(() => state.tx(() => {
    state.appendEvent({ type: 'run.finished', at: 2300, actor: 'controller', runId: 'run-1' })
    throw new Error('injected interruption')
  }), /injected interruption/)
  assert.equal(state.listEvents({ runId: 'run-1' }).length, 2)
})

test('the journal refuses updates and deletes, even from another connection', (t) => {
  const path = database(t)
  const state = new State(path)
  state.appendEvent({ type: 'control.paused', at: 1, actor: 'operator', data: { reason: 'test' } })
  state.close()
  const raw = new DatabaseSync(path)
  t.after(() => raw.close())
  assert.throws(() => raw.exec("UPDATE events SET type = 'x'"), /append-only/)
  assert.throws(() => raw.exec('DELETE FROM events'), /append-only/)
})

test('a version 1 state migrates in place and a read-only handle reads it', (t) => {
  const path = database(t)
  const legacy = new DatabaseSync(path)
  legacy.exec(stateMigrations.slice(0, 1).join('') + `
    INSERT INTO repo_cursors VALUES (7, 1000, 1000);
    PRAGMA user_version = 1;
  `)
  legacy.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run('run-1', 7, 21, 'queued', 2000, JSON.stringify(run))
  legacy.close()
  assert.throws(() => new State(path, { readOnly: true }), /migration/)

  const state = new State(path)
  state.appendEvent({ type: 'run.admitted', at: 2000, actor: 'controller', repoId: 7, issueNumber: 21, runId: 'run-1' })
  state.close()
  const reader = new State(path, { readOnly: true })
  t.after(() => reader.close())
  assert.equal(reader.getRun('run-1')?.issueNumber, 21)
  assert.equal(reader.listEvents({ runId: 'run-1' }).length, 1)
  assert.throws(() => reader.appendEvent({ type: 'run.finished', at: 3000, actor: 'controller', runId: 'run-1' }), /readonly/)
})

test('a version 2 state migrates to lot statuses, worker slots and lots without losing a reference', (t) => {
  const path = database(t)
  const legacy = new DatabaseSync(path)
  legacy.exec(stateMigrations.slice(0, 2).join('') + `
    INSERT INTO repo_cursors VALUES (7, 1000, 1000);
    PRAGMA user_version = 2;
  `)
  legacy.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run('run-1', 7, 21, 'running', 2000, JSON.stringify({ ...run, status: 'running' }))
  legacy.prepare('INSERT INTO attempts VALUES (?, ?, ?, ?, ?)').run('a-1', 'run-1', 2100, null,
    JSON.stringify({ attemptId: 'a-1', runId: 'run-1', stage: 'dev', provider: 'codex', startedAt: 2100 }))
  legacy.prepare(`INSERT INTO questions (run_id, repo_id, issue_number, ordinal, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('run-1', 7, 21, 1, 'Which date format?', 2050)
  legacy.prepare('INSERT INTO outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('run-1', 'question-Q1', 'question', '{}', 'done', 1, 2060, 99)
  legacy.close()

  const state = new State(path)
  t.after(() => state.close())
  assert.equal(state.getRun('run-1')?.status, 'running')
  assert.equal(state.getAttempt('a-1')?.slot, 'write:0')
  assert.equal(state.freeSlot('write', 1), undefined)
  assert.equal(state.listQuestions('run-1')[0]?.text, 'Which date format?')
  assert.equal(state.getEffect('run-1', 'question-Q1')?.remoteId, 99)
  state.saveRun({ ...state.getRun('run-1')!, status: 'waiting_approval' })
  assert.throws(() => state.addAttempt({ attemptId: 'a-2', runId: 'missing', stage: 'dev', startedAt: 1 }), /FOREIGN KEY/)
  const raw = new DatabaseSync(path, { readOnly: true })
  t.after(() => raw.close())
  assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, stateMigrations.length)
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
})

test('a version 3 state keeps its proposed lots and takes the statuses of an execution', (t) => {
  const path = database(t)
  const legacy = new DatabaseSync(path)
  const lot = { repoId: 7, lot: 'lot-pilote', version: 1, runId: 'run-1', status: 'proposed', hash: 'h', createdAt: 2000, steeringIssue: 21,
    route: 'prepare-backlog', stories: [] }
  legacy.exec(stateMigrations.slice(0, 3).join('') + `
    INSERT INTO repo_cursors VALUES (7, 1000, 1000);
    PRAGMA user_version = 3;
  `)
  legacy.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run('run-1', 7, 21, 'waiting_approval', 2000, JSON.stringify(run))
  legacy.prepare('INSERT INTO lots VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(7, 'lot-pilote', 1, 'run-1', 'proposed', 'h', 2000, JSON.stringify(lot))
  legacy.close()

  const state = new State(path)
  t.after(() => state.close())
  const kept = state.getLot(7, 'lot-pilote', 1)!
  assert.deepEqual(kept, lot)
  state.saveLot({ ...kept, status: 'approved' })
  state.addLot({ ...kept, version: 2, status: 'proposed' })
  // One admission per lot: a second approved version is refused by the schema itself.
  assert.throws(() => state.saveLot({ ...kept, version: 2, status: 'approved' }), /UNIQUE/)
  assert.deepEqual(state.listLots(7, 'approved').map((item) => item.version), [1])
})

test('a decision is numbered per issue, answered once, and calibration is one setting per repository', (t) => {
  const state = new State(database(t))
  t.after(() => state.close())
  state.initRepo(run.repoId, 1000)
  state.addRun(run)
  const decision = state.openDecision(run, 'Keep the plugin system?', ['keep', 'simplify'], 2000)
  assert.equal(decision.decisionId, 'D1')
  assert.equal(state.openDecision(run, 'Another one?', ['keep'], 2100).decisionId, 'D2')
  state.answerDecision(decision, 55, 3000, 'simplify')
  assert.throws(() => state.answerDecision(decision, 56, 3100, 'keep'), /already answered/)
  assert.deepEqual(state.listDecisions('run-1').map((item) => [item.decisionId, item.option]), [['D1', 'simplify'], ['D2', undefined]])
  assert.equal(state.getDecision(run.repoId, run.issueNumber, 'D9'), undefined)
  assert.equal(state.calibration(run.repoId), undefined)
  state.setCalibration(run.repoId, 'off', 3000, 'github:17')
  state.setCalibration(run.repoId, 'on', 3100, 'github:17')
  assert.equal(state.calibration(run.repoId), 'on')
})

test('redaction runs before the journal and the artifacts are written', (t) => {
  const state = new State(database(t))
  t.after(() => state.close())
  state.initRepo(run.repoId, 1000)
  state.addRun(run)
  const secrets = [
    'NEON_SENTINEL_ISSUE_BODY', 'ghp_' + 'a'.repeat(36), 'sk-proj-' + 'b'.repeat(24), 'someone@example.org',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----', 'password=hunter22',
  ]
  const event = state.appendEvent({
    type: 'step.finished', at: 3000, actor: 'role:dev', runId: 'run-1', data: { message: secrets.join(' '), nested: [{ token: secrets[1] }] },
  })
  const artifactId = state.addArtifact({
    runId: 'run-1', stepId: 'dev', attemptId: 'a-1', role: 'dev', roleVersion: 'poc-docs-1', schema: 'dev-result@1',
    createdAt: 3000, content: { message: secrets.join('\n') },
  })
  assert.equal(state.addArtifact({
    runId: 'run-1', stepId: 'dev', attemptId: 'a-1', role: 'dev', roleVersion: 'poc-docs-1', schema: 'dev-result@1',
    createdAt: 3001, content: { message: secrets.join('\n') },
  }), artifactId)
  const written = JSON.stringify([event, state.listEvents(), state.listArtifacts('run-1')])
  for (const secret of secrets) assert.equal(written.includes(secret.split('\n')[0]!), false, secret)
  assert.match(written, /\[sentinel\].*\[github-token\].*\[api-key\].*\[email\].*\[private-key\].*password=\[credential\]/)
  assert.equal(redact('Status: Ready, public/logo@2x.png'), 'Status: Ready, public/logo@2x.png')
  assert.deepEqual(redactValue({ count: 3, ok: true, none: null }), { count: 3, ok: true, none: null })
  assert.equal(escapeHtml('<a href="x">\'&</a>'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&lt;/a&gt;')
})

test('the operator pause is journaled once per change', (t) => {
  const state = new State(database(t))
  t.after(() => state.close())
  assert.equal(state.getControl().paused, false)
  assert.equal(state.setPaused(true, 1000, 'operator', 'maintenance', 7), true)
  assert.equal(state.setPaused(true, 1100, 'operator', 'again', 7), false)
  assert.deepEqual(state.getControl(), { paused: true, changedAt: 1000, reason: 'maintenance', actor: 'operator' })
  assert.equal(state.setPaused(false, 1200, 'operator', 'done', 7), true)
  assert.deepEqual(state.listEvents().map((event) => [event.type, event.data.reason]), [
    ['control.paused', 'maintenance'], ['control.resumed', 'done'],
  ])
})

test('two handles competing for the last budget unit get a single reservation', (t) => {
  const path = database(t)
  const first = new State(path)
  const second = new State(path)
  t.after(() => {
    first.close()
    second.close()
  })
  const request = { repoId: 7, kind: 'issue_create', at: 10_000, lot: 'lot-pilote@v1', window: { ms: 86_400_000, max: 10 }, lotMax: 3 }
  assert.equal(first.reserveBudget({ ...request, key: 'us-1' }).granted, true)
  assert.equal(second.reserveBudget({ ...request, key: 'us-2' }).granted, true)
  assert.deepEqual(first.reserveBudget({ ...request, key: 'us-1' }), { granted: true, existing: true, inWindow: 2, inLot: 2 })
  assert.equal(first.reserveBudget({ ...request, key: 'us-3' }).granted, true)
  assert.deepEqual(second.reserveBudget({ ...request, key: 'us-4' }), { granted: false, existing: false, inWindow: 3, inLot: 3 })
  // An uncertain effect keeps its unit; a release frees it.
  second.settleBudget(7, 'issue_create', 'us-3', 'uncertain')
  assert.equal(second.reserveBudget({ ...request, key: 'us-4' }).granted, false)
  second.settleBudget(7, 'issue_create', 'us-3', 'released')
  assert.equal(first.reserveBudget({ ...request, key: 'us-4' }).granted, true)
  // The rolling window counts across lots.
  const window = { repoId: 7, kind: 'issue_create', at: 20_000, window: { ms: 86_400_000, max: 3 } }
  assert.deepEqual(first.reserveBudget({ ...window, key: 'other' }), { granted: false, existing: false, inWindow: 3, inLot: 0 })
  assert.equal(first.reserveBudget({ ...window, at: 10_000 + 86_400_000, key: 'later' }).granted, true)
})
