import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { State, type Effect, type InboxItem, type Run } from '../src/state.js'

const initialRun: Run = {
  runId: 'run-1',
  repoId: 7,
  issueNumber: 21,
  profile: 'poc-docs',
  stage: 'implementation',
  status: 'queued',
  baseRef: 'main',
  branch: 'neon/issue-21',
  brief: { title: 'Update the status', body: 'Update the example documentation.' },
  createdAt: 2000,
  updatedAt: 2000,
}

const command: InboxItem = {
  repoId: initialRun.repoId,
  commentId: 57,
  issueNumber: initialRun.issueNumber,
  authorId: 13,
  createdAt: 2000,
  command: 'start',
  decision: 'pending',
}

test('admission and inbox cursor survive reopening and ignore a replay', () => {
  const directory = mkdtempSync(join(tmpdir(), 'neon-state-'))
  const database = join(directory, 'state.sqlite3')
  let state = new State(database)
  try {
    state.initRepo(initialRun.repoId, 1000)
    assert.throws(() => state.tx(() => {
      state.addInbox(command)
      state.addRun(initialRun)
      state.advanceCursor(initialRun.repoId, 2000)
      throw new Error('injected interruption')
    }), /injected interruption/)
    assert.equal(state.getInbox(command.repoId, command.commentId), undefined)
    assert.equal(state.getRun(initialRun.runId), undefined)
    assert.equal(state.getCursor(initialRun.repoId)?.highWatermark, 1000)

    state.tx(() => {
      assert.equal(state.addInbox(command), true)
      state.addRun(initialRun)
      state.saveInbox({ ...command, runId: initialRun.runId, decision: 'accepted' })
      state.advanceCursor(initialRun.repoId, 2000)
    })
    state.close()
    state = new State(database)
    state.initRepo(initialRun.repoId, 3000)
    state.advanceCursor(initialRun.repoId, 1500)

    assert.equal(state.addInbox(command), false)
    assert.equal(state.getCursor(initialRun.repoId)?.activatedAt, 1000)
    assert.equal(state.getCursor(initialRun.repoId)?.highWatermark, 2000)
    assert.equal(state.getInbox(command.repoId, command.commentId)?.decision, 'accepted')
    assert.deepEqual(state.listRuns(['queued']), [initialRun])
    assert.throws(() => state.addRun({ ...initialRun, runId: 'overlapping-run' }), /UNIQUE/)
  } finally {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an unpublished question buffers its answer and a reconciled publication admits it once', () => {
  const state = new State(':memory:')
  try {
    state.initRepo(initialRun.repoId, 1000)
    state.addRun(initialRun)
    const effect: Effect = {
      runId: initialRun.runId, actionKey: 'question-Q1', type: 'question',
      payload: { text: 'Ready or Available?' }, status: 'pending', attempts: 0, nextAt: 2000,
    }
    state.tx(() => {
      assert.equal(state.openQuestion(initialRun.runId, 'Ready or Available?', 2000).questionId, 'Q1')
      assert.equal(state.addEffect(effect), true)
    })
    const comment = {
      ...command, commentId: 61, createdAt: 3000, command: 'answer' as const,
      questionId: 'Q1', answer: 'Use Available.', decision: 'deferred',
    }
    assert.equal(state.addInbox(comment), true)
    assert.equal(state.answerQuestion(initialRun.runId, 'Q1', 61, 3000, 'Use Available.'), false)
    assert.deepEqual(state.listInbox('deferred'), [comment])
    state.saveEffect({ ...effect, status: 'sending', attempts: 1 })
    assert.equal(state.listEffects(3000)[0]?.status, 'sending')

    state.tx(() => {
      state.recordQuestionPublication(initialRun.runId, 'Q1', 60, 3000)
      state.saveEffect({ ...effect, status: 'done', attempts: 1, remoteId: 60 })
    })
    assert.equal(state.answerQuestion(initialRun.runId, 'Q1', 59, 3000, 'Too early.'), false)
    state.tx(() => {
      assert.equal(state.answerQuestion(initialRun.runId, 'Q1', 61, 3000, 'Use Available.'), true)
      state.saveInbox({ ...comment, decision: 'accepted', runId: initialRun.runId })
    })
    assert.equal(state.answerQuestion(initialRun.runId, 'Q1', 62, 4000, 'Use Ready instead.'), false)
    assert.equal(state.getRun(initialRun.runId)?.status, 'queued')
    assert.equal(state.listQuestions(initialRun.runId)[0]?.answer, 'Use Available.')
    assert.deepEqual(state.listEffects(4000), [])
    assert.deepEqual(state.listInbox('deferred'), [])
    assert.equal(state.openQuestion(initialRun.runId, 'Which heading?', 4100).questionId, 'Q2')
  } finally {
    state.close()
  }
})

test('the executor slot is exclusive until the current attempt has ended', () => {
  const state = new State(':memory:')
  try {
    state.initRepo(initialRun.repoId, 1000)
    state.addRun(initialRun)
    state.addRun({ ...initialRun, runId: 'run-2', issueNumber: 22 })
    const active = {
      attemptId: 'codex-1', runId: initialRun.runId, stage: 'implementation',
      provider: 'codex' as const, startedAt: 2500,
    }
    const successor = { ...active, attemptId: 'claude-1', provider: 'claude' as const, startedAt: 3500 }
    state.addAttempt(active)
    assert.throws(() => state.addAttempt(successor), /UNIQUE/)
    state.tx(() => {
      state.saveAttempt({ ...active, outcome: 'quota', endedAt: 3000 })
      state.holdProvider('codex', 5000, 3000)
      state.addAttempt(successor)
    })
    assert.equal(state.getAttempt('codex-1')?.outcome, 'quota')
    assert.equal(state.listAttempts(initialRun.runId).filter(attempt => !attempt.endedAt).length, 1)
    state.holdProvider('codex', 4000, 2900)
    assert.equal(state.providerHold('codex')?.until, 5000)
  } finally {
    state.close()
  }
})
