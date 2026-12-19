import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

export type Provider = 'codex' | 'claude'
export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'waiting_quota'
  | 'verifying'
  | 'publishing'
  | 'pr_open'
  | 'blocked'
  | 'closed'

export interface RepoCursor {
  repoId: number
  activatedAt: number
  highWatermark: number
}

export interface InboxItem {
  repoId: number
  commentId: number
  issueNumber: number
  authorId: number
  createdAt: number
  decision: string
  command?: 'start' | 'answer'
  questionId?: string
  answer?: string
  runId?: string
}

export interface Run {
  runId: string
  repoId: number
  issueNumber: number
  profile: string
  stage: string
  status: RunStatus
  baseRef: string
  branch: string
  brief: { title: string; body: string }
  createdAt: number
  updatedAt: number
  baseSha?: string
  checkoutPath?: string
  specificationsRef?: string
  instructions?: string
  promptVersion?: string
  questionId?: string
  candidateSha?: string
  verifiedSha?: string
  prNumber?: number
  provider?: Provider
  nextAt?: number
  feedback?: string
}

export interface Attempt {
  attemptId: string
  runId: string
  stage: string
  startedAt: number
  provider?: Provider
  endedAt?: number
  sessionId?: string
  turnId?: string
  containerId?: string
  outcome?: string
  nextAt?: number
  traceRef?: string
}

export interface Question {
  runId: string
  questionId: string
  text: string
  createdAt: number
  publicationCommentId?: number
  publishedAt?: number
  answerCommentId?: number
  answeredAt?: number
  answer?: string
}

export interface Effect {
  runId: string
  actionKey: string
  type: string
  payload: Record<string, unknown>
  status: 'pending' | 'sending' | 'uncertain' | 'done' | 'blocked'
  attempts: number
  nextAt: number
  remoteId?: number
}

export interface ProviderHold {
  provider: Provider
  observedAt: number
  until?: number
}

type Row = Record<string, SQLOutputValue>

const migration1 = `
  CREATE TABLE repo_cursors (
    repo_id INTEGER PRIMARY KEY,
    activated_at INTEGER NOT NULL,
    high_watermark INTEGER NOT NULL CHECK (high_watermark >= activated_at)
  ) STRICT;

  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    repo_id INTEGER NOT NULL REFERENCES repo_cursors,
    issue_number INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'running', 'waiting_input', 'waiting_quota', 'verifying',
      'publishing', 'pr_open', 'blocked', 'closed'
    )),
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
    UNIQUE (run_id, repo_id, issue_number)
  ) STRICT;
  CREATE UNIQUE INDEX runs_active_issue ON runs (repo_id, issue_number)
    WHERE status <> 'closed';
  CREATE INDEX runs_queue ON runs (status, created_at, run_id);

  CREATE TABLE inbox (
    repo_id INTEGER NOT NULL REFERENCES repo_cursors,
    comment_id INTEGER NOT NULL,
    issue_number INTEGER NOT NULL,
    author_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    decision TEXT NOT NULL,
    run_id TEXT REFERENCES runs,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
    PRIMARY KEY (repo_id, comment_id)
  ) STRICT;
  CREATE INDEX inbox_recheck ON inbox (decision, created_at, comment_id);

  CREATE TABLE attempts (
    attempt_id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object')
  ) STRICT;
  CREATE INDEX attempts_run ON attempts (run_id, started_at, attempt_id);
  CREATE UNIQUE INDEX attempts_worker_slot ON attempts ((1)) WHERE ended_at IS NULL;

  CREATE TABLE questions (
    run_id TEXT NOT NULL,
    repo_id INTEGER NOT NULL,
    issue_number INTEGER NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal > 0),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    publication_comment_id INTEGER,
    published_at INTEGER,
    answer_comment_id INTEGER,
    answered_at INTEGER,
    answer TEXT,
    PRIMARY KEY (repo_id, issue_number, ordinal),
    FOREIGN KEY (run_id, repo_id, issue_number) REFERENCES runs (run_id, repo_id, issue_number),
    CHECK ((publication_comment_id IS NULL) = (published_at IS NULL)),
    CHECK ((answer_comment_id IS NULL) = (answered_at IS NULL)),
    CHECK ((answer_comment_id IS NULL) = (answer IS NULL))
  ) STRICT;
  CREATE INDEX questions_run ON questions (run_id, ordinal);
  CREATE UNIQUE INDEX questions_active ON questions (run_id) WHERE answer_comment_id IS NULL;

  CREATE TABLE outbox (
    run_id TEXT NOT NULL REFERENCES runs,
    action_key TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
    status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'uncertain', 'done', 'blocked')),
    attempts INTEGER NOT NULL CHECK (attempts >= 0),
    next_at INTEGER NOT NULL,
    remote_id INTEGER,
    PRIMARY KEY (run_id, action_key)
  ) STRICT;
  CREATE INDEX outbox_ready ON outbox (next_at, run_id, action_key)
    WHERE status IN ('pending', 'sending', 'uncertain');

  CREATE TABLE provider_holds (
    provider TEXT PRIMARY KEY NOT NULL CHECK (provider IN ('codex', 'claude')),
    observed_at INTEGER NOT NULL,
    until_at INTEGER
  ) STRICT;
`

function document<T>(row: Row | undefined): T | undefined {
  return row && JSON.parse(row.data as string) as T
}

function questionFromRow(row: Row): Question {
  const question: Question = {
    runId: row.run_id as string,
    questionId: `Q${row.ordinal}`,
    text: row.text as string,
    createdAt: row.created_at as number,
  }
  if (row.publication_comment_id !== null) {
    question.publicationCommentId = row.publication_comment_id as number
    question.publishedAt = row.published_at as number
  }
  if (row.answer_comment_id !== null) {
    question.answerCommentId = row.answer_comment_id as number
    question.answeredAt = row.answered_at as number
    question.answer = row.answer as string
  }
  return question
}

function effectFromRow(row: Row): Effect {
  const effect: Effect = {
    runId: row.run_id as string,
    actionKey: row.action_key as string,
    type: row.type as string,
    payload: JSON.parse(row.payload as string) as Effect['payload'],
    status: row.status as Effect['status'],
    attempts: row.attempts as number,
    nextAt: row.next_at as number,
  }
  if (row.remote_id !== null) effect.remoteId = row.remote_id as number
  return effect
}

function questionOrdinal(questionId: string): number {
  if (!/^Q[1-9]\d*$/.test(questionId)) throw new Error('Invalid question identifier')
  const ordinal = Number(questionId.slice(1))
  if (!Number.isSafeInteger(ordinal)) throw new Error('Invalid question identifier')
  return ordinal
}

export class State {
  private readonly db: DatabaseSync
  private transactionDepth = 0

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 })
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
      this.tx(() => {
        const row = this.db.prepare('PRAGMA user_version').get()
        if (row?.user_version === 0) this.db.exec(migration1 + 'PRAGMA user_version = 1;')
        else if (row?.user_version !== 1) throw new Error('Unsupported Neon state schema version')
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  tx<T>(fn: () => T): T {
    const depth = this.transactionDepth
    const savepoint = `neon_${depth}`
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`)
    this.transactionDepth++
    try {
      const result = fn()
      if (result instanceof Promise) throw new Error('Neon state transactions must be synchronous')
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`)
      return result
    } catch (error) {
      this.db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
      throw error
    } finally {
      this.transactionDepth--
    }
  }

  initRepo(repoId: number, activatedAt: number): void {
    this.db.prepare(`
      INSERT INTO repo_cursors VALUES (?, ?, ?)
      ON CONFLICT (repo_id) DO NOTHING
    `).run(repoId, activatedAt, activatedAt)
  }

  getCursor(repoId: number): RepoCursor | undefined {
    return this.db.prepare(`
      SELECT repo_id AS repoId, activated_at AS activatedAt, high_watermark AS highWatermark
      FROM repo_cursors WHERE repo_id = ?
    `).get(repoId) as unknown as RepoCursor | undefined
  }

  advanceCursor(repoId: number, watermark: number): void {
    this.db.prepare(`
      UPDATE repo_cursors SET high_watermark = max(high_watermark, ?) WHERE repo_id = ?
    `).run(watermark, repoId)
  }

  getInbox(repoId: number, commentId: number): InboxItem | undefined {
    return document<InboxItem>(this.db.prepare(`
      SELECT data FROM inbox WHERE repo_id = ? AND comment_id = ?
    `).get(repoId, commentId))
  }

  listInbox(decision: string): InboxItem[] {
    return this.db.prepare(`
      SELECT data FROM inbox WHERE decision = ? ORDER BY created_at, comment_id
    `).all(decision).map(row => document<InboxItem>(row)!)
  }

  addInbox(item: InboxItem): boolean {
    const result = this.db.prepare(`
      INSERT INTO inbox VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (repo_id, comment_id) DO NOTHING
    `).run(
      item.repoId, item.commentId, item.issueNumber, item.authorId, item.createdAt,
      item.decision, item.runId ?? null, JSON.stringify(item),
    )
    return result.changes === 1
  }

  saveInbox(item: InboxItem): void {
    const result = this.db.prepare(`
      UPDATE inbox SET decision = ?, run_id = ?, data = ?
      WHERE repo_id = ? AND comment_id = ?
    `).run(item.decision, item.runId ?? null, JSON.stringify(item), item.repoId, item.commentId)
    if (result.changes !== 1) throw new Error('Unknown inbox event')
  }

  getRun(runId: string): Run | undefined {
    return document<Run>(this.db.prepare('SELECT data FROM runs WHERE run_id = ?').get(runId))
  }

  findRun(repoId: number, issueNumber: number): Run | undefined {
    return document<Run>(this.db.prepare(`
      SELECT data FROM runs WHERE repo_id = ? AND issue_number = ?
      ORDER BY (status = 'closed'), created_at DESC, run_id DESC LIMIT 1
    `).get(repoId, issueNumber))
  }

  listRuns(statuses?: readonly RunStatus[]): Run[] {
    if (statuses?.length === 0) return []
    const filter = statuses ? `WHERE status IN (${statuses.map(() => '?').join(', ')})` : ''
    return this.db.prepare(`
      SELECT data FROM runs ${filter} ORDER BY created_at, run_id
    `).all(...(statuses ?? [])).map(row => document<Run>(row)!)
  }

  addRun(run: Run): void {
    this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run(
      run.runId, run.repoId, run.issueNumber, run.status, run.createdAt, JSON.stringify(run),
    )
  }

  saveRun(run: Run): void {
    const result = this.db.prepare(`
      UPDATE runs SET status = ?, data = ?
      WHERE run_id = ? AND repo_id = ? AND issue_number = ? AND created_at = ?
    `).run(run.status, JSON.stringify(run), run.runId, run.repoId, run.issueNumber, run.createdAt)
    if (result.changes !== 1) throw new Error('Unknown run or changed run identity')
  }

  getAttempt(attemptId: string): Attempt | undefined {
    return document<Attempt>(this.db.prepare(`
      SELECT data FROM attempts WHERE attempt_id = ?
    `).get(attemptId))
  }

  listAttempts(runId?: string): Attempt[] {
    const statement = this.db.prepare(`
      SELECT data FROM attempts ${runId === undefined ? '' : 'WHERE run_id = ?'}
      ORDER BY started_at, attempt_id
    `)
    const rows = runId === undefined ? statement.all() : statement.all(runId)
    return rows.map(row => document<Attempt>(row)!)
  }

  addAttempt(attempt: Attempt): void {
    this.db.prepare('INSERT INTO attempts VALUES (?, ?, ?, ?, ?)').run(
      attempt.attemptId, attempt.runId, attempt.startedAt, attempt.endedAt ?? null, JSON.stringify(attempt),
    )
  }

  saveAttempt(attempt: Attempt): void {
    const result = this.db.prepare(`
      UPDATE attempts SET ended_at = ?, data = ?
      WHERE attempt_id = ? AND run_id = ? AND started_at = ?
        AND (ended_at IS NULL OR ended_at = ?)
    `).run(
      attempt.endedAt ?? null, JSON.stringify(attempt), attempt.attemptId, attempt.runId,
      attempt.startedAt, attempt.endedAt ?? null,
    )
    if (result.changes !== 1) throw new Error('Unknown attempt or changed attempt identity')
  }

  openQuestion(runId: string, text: string, createdAt: number): Question {
    return this.tx(() => {
      const run = this.getRun(runId)
      if (!run || run.questionId !== undefined || run.status === 'closed') {
        throw new Error('Run cannot accept a question')
      }
      const row = this.db.prepare(`
        SELECT coalesce(max(ordinal), 0) AS last FROM questions
        WHERE repo_id = ? AND issue_number = ?
      `).get(run.repoId, run.issueNumber)
      const ordinal = (row?.last as number) + 1
      const questionId = `Q${ordinal}`
      this.db.prepare(`
        INSERT INTO questions (run_id, repo_id, issue_number, ordinal, text, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(runId, run.repoId, run.issueNumber, ordinal, text, createdAt)
      this.saveRun({ ...run, status: 'waiting_input', questionId, updatedAt: createdAt })
      return { runId, questionId, text, createdAt }
    })
  }

  getQuestion(runId: string): Question | undefined {
    const row = this.db.prepare(`
      SELECT * FROM questions WHERE run_id = ? AND answer_comment_id IS NULL
    `).get(runId)
    return row && questionFromRow(row)
  }

  listQuestions(runId: string): Question[] {
    return this.db.prepare(`
      SELECT * FROM questions WHERE run_id = ? ORDER BY ordinal
    `).all(runId).map(questionFromRow)
  }

  recordQuestionPublication(runId: string, questionId: string, commentId: number, publishedAt: number): void {
    const result = this.db.prepare(`
      UPDATE questions SET publication_comment_id = ?, published_at = ?
      WHERE run_id = ? AND ordinal = ? AND (
        publication_comment_id IS NULL OR (publication_comment_id = ? AND published_at = ?)
      )
    `).run(commentId, publishedAt, runId, questionOrdinal(questionId), commentId, publishedAt)
    if (result.changes !== 1) throw new Error('Unknown or conflicting question publication')
  }

  answerQuestion(runId: string, questionId: string, commentId: number, createdAt: number, answer: string): boolean {
    if (answer.trim().length === 0) return false
    return this.tx(() => {
      const run = this.getRun(runId)
      if (run?.status !== 'waiting_input' || run.questionId !== questionId) return false
      const result = this.db.prepare(`
        UPDATE questions SET answer_comment_id = ?, answered_at = ?, answer = ?
        WHERE run_id = ? AND ordinal = ? AND answer_comment_id IS NULL
          AND publication_comment_id IS NOT NULL
          AND (published_at < ? OR (published_at = ? AND publication_comment_id < ?))
      `).run(commentId, createdAt, answer, runId, questionOrdinal(questionId), createdAt, createdAt, commentId)
      if (result.changes !== 1) return false
      delete run.questionId
      delete run.nextAt
      this.saveRun({ ...run, status: 'queued', updatedAt: Math.max(run.updatedAt, createdAt) })
      return true
    })
  }

  addEffect(effect: Effect): boolean {
    const result = this.db.prepare(`
      INSERT INTO outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (run_id, action_key) DO NOTHING
    `).run(
      effect.runId, effect.actionKey, effect.type, JSON.stringify(effect.payload), effect.status,
      effect.attempts, effect.nextAt, effect.remoteId ?? null,
    )
    if (result.changes === 1) return true
    const existing = this.getEffect(effect.runId, effect.actionKey)
    if (existing?.type !== effect.type || JSON.stringify(existing.payload) !== JSON.stringify(effect.payload)) {
      throw new Error('Outbox action key already used by a different effect')
    }
    return false
  }

  getEffect(runId: string, actionKey: string): Effect | undefined {
    const row = this.db.prepare('SELECT * FROM outbox WHERE run_id = ? AND action_key = ?').get(runId, actionKey)
    return row && effectFromRow(row)
  }

  listEffects(now: number = Date.now()): Effect[] {
    return this.db.prepare(`
      SELECT * FROM outbox WHERE status IN ('pending', 'sending', 'uncertain') AND next_at <= ?
      ORDER BY next_at, run_id, action_key
    `).all(now).map(effectFromRow)
  }

  saveEffect(effect: Effect): void {
    const result = this.db.prepare(`
      UPDATE outbox SET status = ?, attempts = ?, next_at = ?, remote_id = ?
      WHERE run_id = ? AND action_key = ? AND type = ? AND payload = ?
    `).run(
      effect.status, effect.attempts, effect.nextAt, effect.remoteId ?? null,
      effect.runId, effect.actionKey, effect.type, JSON.stringify(effect.payload),
    )
    if (result.changes !== 1) throw new Error('Unknown or changed outbox effect')
  }

  holdProvider(provider: Provider, until?: number, observedAt: number = Date.now()): void {
    this.db.prepare(`
      INSERT INTO provider_holds VALUES (?, ?, ?)
      ON CONFLICT (provider) DO UPDATE SET observed_at = excluded.observed_at, until_at = excluded.until_at
      WHERE excluded.observed_at >= provider_holds.observed_at
    `).run(provider, observedAt, until ?? null)
  }

  providerHold(provider: Provider): ProviderHold | undefined {
    const row = this.db.prepare('SELECT * FROM provider_holds WHERE provider = ?').get(provider)
    if (!row) return undefined
    const hold: ProviderHold = { provider, observedAt: row.observed_at as number }
    if (row.until_at !== null) hold.until = row.until_at as number
    return hold
  }
}
