import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { redactValue } from './redact.js'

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
  | 'preparing'
  | 'proposing'
  | 'waiting_approval'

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
  command?: 'start' | 'answer' | 'execute' | 'resume' | 'calibration' | 'promote' | 'change'
  questionId?: string
  answer?: string
  /** `/neon execute <lot>@v<version>` */
  lot?: string
  version?: number
  /** `/neon calibration on|off` */
  calibration?: 'on' | 'off'
  /** `/neon change <text>` */
  change?: string
  /** `/neon promote <commit>`; `promotedFrom` is the base head read just before the branch was moved. */
  commit?: string
  promotedFrom?: string
  runId?: string
  /** Set when Neon gives the command itself in an autonomous project: the comment is then one of its own, `authorId` 0. */
  by?: 'controller' | 'role:user'
  /** Owed on GitHub: a 👀 on the command, and `reply` when it is refused or has a result to tell. Removed once sent. */
  receipt?: { reply?: string }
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
  /** Where a blocked run stopped: `/neon resume` puts it back there when only an effect failed. */
  blockedFrom?: { status: RunStatus; stage: string }
  /** Rule that blocked the run: it decides what `/neon resume` does. */
  blockedBy?: string
  /** Blocked run this one replaces: its answered questions still hold. */
  resumedFrom?: string
  /** First preparation of the request this run belongs to; absent on that one, and on runs older than the field. */
  instruction?: string
  /** The front desk issue this request came from, and its run there; on the first preparation of the request, and on its report. */
  requestedBy?: { repoId: number; issue: number; runId: string }
  /** What happens to a blocked run of an autonomous project; absent when the maintainer has to act. */
  recovery?: Recovery
  /** Recoveries Neon already went through for this story or preparation: each one happens once. */
  recovered?: Recovery['by'][]
  /** The story of an approved lot this run implements; the run itself lives on the steering issue. */
  story?: { lot: string; version: number; key: string; issue: number }
  /** Integration head the verified SHA was checked against. */
  checkedAgainst?: string
  /** SHA Neon last confirmed on the remote work branch. */
  publishedSha?: string
  /** Pull requests opened for the story so far. */
  pulls?: number
  /** The maintainer sent the story back to the dev role, with this guidance. */
  rework?: string
  /** Last verdict of the merge gate, `<rule>:<verdict>`: a tick journals it only when it changes. */
  mergeVerdict?: string
  mergeRefusals?: number
  mergedBy?: 'neon' | 'maintainer'
  /** The pull request was merged while a new version was being written: that version is dropped. */
  mergedEarly?: boolean
  /** Proof of the merge: the commit on the integration branch, then the journal commit on top of it. */
  mergeSha?: string
  journalSha?: string
  /** The journal commit differs from the verified SHA by journal entries only: the checks hold on it. */
  integrationProven?: boolean
  /** The checks already failed on the base before the story started, and still do. */
  baseRed?: boolean
}

/**
 * `retry` and `conflict`: Neon tries again by itself. `user`: the `user` role reduces the story or drops it, then
 * `reduced`: Neon tries again with less. `key` is the comment that announced the block.
 */
export interface Recovery {
  by: 'retry' | 'conflict' | 'user' | 'reduced'
  key: string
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
  /** Worker slot held while the attempt is open, `<kind>:<index>`; a graph thread holds none. */
  slot?: string
  /** Graph thread that started this worker call. */
  parentId?: string
  /** Failed drives of a graph thread, retried with a backoff. */
  failures?: number
}

export type SlotKind = 'write' | 'read' | 'check'

/** `stale`: replaced by the next version, or drifted from its issues. `done`: every story is merged. */
export type LotStatus = 'proposing' | 'proposed' | 'approved' | 'stale' | 'done'

export interface LotStory {
  key: string
  title: string
  summary: string
  criteria: string[]
  deps: string[]
  refs: string[]
  size: 'S' | 'M' | 'L'
  introduces: string[]
  /** `create` gets a new issue; `update` and `reuse` keep an existing one; `steering` is the steering issue itself. */
  action: 'create' | 'update' | 'reuse' | 'steering'
  issue?: number
  /** Hash of the title and body the story's issue had when the lot was proposed: what the maintainer approves. */
  textHash?: string
  /** The project contract keeps this story for the maintainer (`humanStops`). */
  humanStop?: true
}

/** A lot manifest: `hash` covers the approved fields of the stories, never the issue numbers. */
export interface Lot {
  repoId: number
  lot: string
  version: number
  runId: string
  status: LotStatus
  hash: string
  createdAt: number
  steeringIssue: number
  route: 'prepare-backlog' | 'fix' | 'story'
  stories: LotStory[]
  /** What the request still needs after this lot, in the planner's words. Shown, not approved: outside the hash. */
  later?: string
  /** What changed since the previous version, for a version made from edited issues. Shown, outside the hash. */
  delta?: string[]
  approval?: { by: number; at: number; commentId: number }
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

/** A choice `D<n>` left to the maintainer; it holds the merge, not the work. */
export interface Decision {
  runId: string
  repoId: number
  issueNumber: number
  decisionId: string
  text: string
  options: string[]
  createdAt: number
  answerCommentId?: number
  answeredAt?: number
  option?: string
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

export type EventType =
  | 'run.admitted' | 'route.selected' | 'step.started' | 'step.finished' | 'decision.recorded'
  | 'gate.decided' | 'effect.intent' | 'effect.confirmed' | 'effect.uncertain' | 'effect.blocked'
  | 'run.waiting' | 'approval.recorded' | 'run.resumed' | 'run.blocked' | 'run.finished'
  | 'control.started' | 'control.paused' | 'control.resumed' | 'intervention.recorded' | 'alert.sent' | 'hypothesis.recorded'
  | 'decision.requested' | 'decision.answered'

export interface EventInput {
  type: EventType
  at: number
  /** `controller`, `operator`, `github:<user id>` or `role:<name>`. */
  actor: string
  repoId?: number
  issueNumber?: number
  runId?: string
  parentRunId?: string
  stepId?: string
  attemptId?: string
  /** Stable key of the input that caused the event: a replayed input finds its event again. */
  sourceKey?: string
  data?: Record<string, unknown>
}

export interface NeonEvent extends EventInput {
  id: number
  eventId: string
  schemaVersion: number
  seq: number
  data: Record<string, unknown>
}

export interface Control {
  paused: boolean
  changedAt: number
  reason?: string
  actor?: string
}

export interface Artifact {
  artifactId: string
  runId: string
  stepId: string
  attemptId?: string
  role: string
  roleVersion: string
  schema: string
  contentHash: string
  createdAt: number
  content: unknown
}

export type BudgetStatus = 'reserved' | 'confirmed' | 'uncertain' | 'released'

export interface BudgetRequest {
  repoId: number
  kind: string
  key: string
  at: number
  lot?: string
  runId?: string
  /** At most `max` active reservations of this kind in the last `ms` for the repository. */
  window?: { ms: number; max: number }
  /** At most `max` active reservations of this kind in the lot. */
  lotMax?: number
}

export interface BudgetDecision {
  granted: boolean
  existing: boolean
  inWindow: number
  inLot: number
}

type Row = Record<string, SQLOutputValue>

/** Written next to the state when it cannot be written; only `neon admin resume` removes it. */
export function frozenMarker(statePath: string): string {
  return statePath + '.frozen'
}

/** Text an agent received, redacted, kept next to the state for the journal export. */
export function promptPath(statePath: string, attemptId: string): string {
  return join(dirname(statePath), 'prompts', attemptId + '.txt')
}

const eventSchemaVersion = 1
const schemaVersion = 5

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

// Journal, operator control, typed step outputs and effect budgets (M1).
const migration2 = `
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    schema_version INTEGER NOT NULL,
    stream TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    repo_id INTEGER,
    issue_number INTEGER,
    run_id TEXT,
    parent_run_id TEXT,
    step_id TEXT,
    attempt_id TEXT,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    type TEXT NOT NULL,
    source_key TEXT UNIQUE,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
    UNIQUE (stream, seq)
  ) STRICT;
  CREATE INDEX events_run ON events (run_id, seq) WHERE run_id IS NOT NULL;
  CREATE INDEX events_issue ON events (repo_id, issue_number, id);
  CREATE TRIGGER events_append_only_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'Neon events are append-only'); END;
  CREATE TRIGGER events_append_only_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'Neon events are append-only'); END;

  CREATE TABLE control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
    changed_at INTEGER NOT NULL,
    reason TEXT,
    actor TEXT
  ) STRICT;
  INSERT INTO control (id, paused, changed_at) VALUES (1, 0, 0);

  CREATE TABLE artifacts (
    artifact_id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs,
    step_id TEXT NOT NULL,
    attempt_id TEXT,
    role TEXT NOT NULL,
    role_version TEXT NOT NULL,
    schema TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    content TEXT NOT NULL CHECK (json_valid(content))
  ) STRICT;
  CREATE INDEX artifacts_run ON artifacts (run_id, created_at, artifact_id);

  CREATE TABLE budget_reservations (
    repo_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    lot TEXT,
    run_id TEXT,
    reserved_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'confirmed', 'uncertain', 'released')),
    PRIMARY KEY (repo_id, kind, key)
  ) STRICT;
  CREATE INDEX budget_window ON budget_reservations (repo_id, kind, reserved_at) WHERE status <> 'released';
`

// Lot preparation (M2): lot statuses on runs (table rebuild, foreign keys off), worker slots per kind, lots.
const migration3 = `
  CREATE TABLE runs_v3 (
    run_id TEXT PRIMARY KEY NOT NULL,
    repo_id INTEGER NOT NULL REFERENCES repo_cursors,
    issue_number INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'running', 'waiting_input', 'waiting_quota', 'verifying',
      'publishing', 'pr_open', 'blocked', 'closed',
      'preparing', 'proposing', 'waiting_approval'
    )),
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
    UNIQUE (run_id, repo_id, issue_number)
  ) STRICT;
  INSERT INTO runs_v3 SELECT run_id, repo_id, issue_number, status, created_at, data FROM runs;
  DROP TABLE runs;
  ALTER TABLE runs_v3 RENAME TO runs;
  CREATE UNIQUE INDEX runs_active_issue ON runs (repo_id, issue_number) WHERE status <> 'closed';
  CREATE INDEX runs_queue ON runs (status, created_at, run_id);

  ALTER TABLE attempts ADD COLUMN slot TEXT;
  UPDATE attempts SET
    slot = CASE json_extract(data, '$.stage') WHEN 'verify' THEN 'check:0' ELSE 'write:0' END,
    data = json_set(data, '$.slot', CASE json_extract(data, '$.stage') WHEN 'verify' THEN 'check:0' ELSE 'write:0' END)
  WHERE ended_at IS NULL AND json_extract(data, '$.stage') IN ('dev', 'verify');
  DROP INDEX attempts_worker_slot;
  CREATE UNIQUE INDEX attempts_slot ON attempts (slot) WHERE ended_at IS NULL;

  CREATE TABLE lots (
    repo_id INTEGER NOT NULL REFERENCES repo_cursors,
    lot TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    run_id TEXT NOT NULL REFERENCES runs,
    status TEXT NOT NULL CHECK (status IN ('proposing', 'proposed')),
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
    PRIMARY KEY (repo_id, lot, version)
  ) STRICT;
  CREATE INDEX lots_run ON lots (run_id);
`

// Lot execution (M3): lot statuses after the proposal (table rebuild), one approved version per lot, decisions
// left to the maintainer, calibration set by command.
const migration4 = `
  CREATE TABLE lots_v4 (
    repo_id INTEGER NOT NULL REFERENCES repo_cursors,
    lot TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    run_id TEXT NOT NULL REFERENCES runs,
    status TEXT NOT NULL CHECK (status IN ('proposing', 'proposed', 'approved', 'stale', 'done')),
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
    PRIMARY KEY (repo_id, lot, version)
  ) STRICT;
  INSERT INTO lots_v4 SELECT repo_id, lot, version, run_id, status, hash, created_at, data FROM lots;
  DROP TABLE lots;
  ALTER TABLE lots_v4 RENAME TO lots;
  CREATE INDEX lots_run ON lots (run_id);
  CREATE UNIQUE INDEX lots_approved ON lots (repo_id, lot) WHERE status = 'approved';

  CREATE TABLE decisions (
    repo_id INTEGER NOT NULL,
    issue_number INTEGER NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal > 0),
    run_id TEXT NOT NULL REFERENCES runs,
    text TEXT NOT NULL,
    options TEXT NOT NULL CHECK (json_valid(options) AND json_type(options) = 'array'),
    created_at INTEGER NOT NULL,
    answer_comment_id INTEGER,
    answered_at INTEGER,
    option TEXT,
    PRIMARY KEY (repo_id, issue_number, ordinal),
    CHECK ((answer_comment_id IS NULL) = (answered_at IS NULL)),
    CHECK ((answer_comment_id IS NULL) = (option IS NULL))
  ) STRICT;
  CREATE INDEX decisions_run ON decisions (run_id, ordinal);

  CREATE TABLE calibration (
    repo_id INTEGER PRIMARY KEY REFERENCES repo_cursors,
    setting TEXT NOT NULL CHECK (setting IN ('on', 'off')),
    changed_at INTEGER NOT NULL,
    actor TEXT NOT NULL
  ) STRICT;
`

// Projects Neon created for a request of the front desk, beside those the operator declares.
const migration5 = `
  CREATE TABLE projects (
    repo_id INTEGER PRIMARY KEY REFERENCES repo_cursors,
    run_id TEXT NOT NULL REFERENCES runs,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object')
  ) STRICT;
`

/** Schema migrations in order: entry n brings `user_version` n to n + 1. */
export const stateMigrations: readonly string[] = [migration1, migration2, migration3, migration4, migration5]

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

function optional<T>(value: SQLOutputValue | undefined): T | undefined {
  return value === null || value === undefined ? undefined : value as T
}

function eventFromRow(row: Row): NeonEvent {
  const event: NeonEvent = {
    id: row.id as number,
    eventId: row.event_id as string,
    schemaVersion: row.schema_version as number,
    seq: row.seq as number,
    type: row.type as EventType,
    at: row.at as number,
    actor: row.actor as string,
    data: JSON.parse(row.data as string) as Record<string, unknown>,
  }
  const fields = {
    repoId: optional<number>(row.repo_id), issueNumber: optional<number>(row.issue_number),
    runId: optional<string>(row.run_id), parentRunId: optional<string>(row.parent_run_id),
    stepId: optional<string>(row.step_id), attemptId: optional<string>(row.attempt_id),
    sourceKey: optional<string>(row.source_key),
  }
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) Object.assign(event, { [key]: value })
  return event
}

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

function decisionFromRow(row: Row): Decision {
  const decision: Decision = {
    runId: row.run_id as string, repoId: row.repo_id as number, issueNumber: row.issue_number as number,
    decisionId: `D${row.ordinal}`, text: row.text as string, options: JSON.parse(row.options as string) as string[],
    createdAt: row.created_at as number,
  }
  if (row.answer_comment_id !== null) {
    decision.answerCommentId = row.answer_comment_id as number
    decision.answeredAt = row.answered_at as number
    decision.option = row.option as string
  }
  return decision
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

function ordinalOf(id: string, prefix: 'Q' | 'D'): number {
  const ordinal = Number(id.slice(1))
  if (!/^[QD][1-9]\d*$/.test(id) || !id.startsWith(prefix) || !Number.isSafeInteger(ordinal)) throw new Error('Invalid question identifier')
  return ordinal
}

export class State {
  private readonly db: DatabaseSync
  private transactionDepth = 0

  /** A read-only handle never migrates: it serves `neon trace` next to a running controller. */
  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.db = new DatabaseSync(path, { timeout: 5000, readOnly: options.readOnly === true })
    try {
      if (options.readOnly) {
        this.db.exec('PRAGMA foreign_keys = ON;')
        if (this.db.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion) {
          throw new Error('Neon state is missing or needs a migration by the controller')
        }
        return
      }
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
      // A table rebuild needs foreign keys off, which SQLite only accepts outside a transaction.
      this.db.exec('PRAGMA foreign_keys = OFF;')
      this.tx(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version as number
        if (!Number.isInteger(version) || version < 0 || version > schemaVersion) {
          throw new Error('Unsupported Neon state schema version')
        }
        if (version === schemaVersion) return
        for (const migration of stateMigrations.slice(version)) this.db.exec(migration)
        if (this.db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Neon state migration broke a foreign key')
        this.db.exec(`PRAGMA user_version = ${schemaVersion};`)
      })
      this.db.exec('PRAGMA foreign_keys = ON;')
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

  /** Registers a project Neon created, and reads its comments from now on. */
  addProject(project: { id: number }, runId: string, createdAt: number): void {
    this.tx(() => {
      this.initRepo(project.id, createdAt)
      this.db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(project.id, runId, createdAt, JSON.stringify(project))
    })
  }

  /** The settings of the projects Neon created, oldest first; `projects.ts` validates them. */
  listProjects(): { runId: string; project: unknown }[] {
    return this.db.prepare('SELECT run_id, data FROM projects ORDER BY created_at, repo_id').all()
      .map(row => ({ runId: row.run_id as string, project: JSON.parse(row.data as string) as unknown }))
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

  listReceipts(repoId: number): InboxItem[] {
    return this.db.prepare(`
      SELECT data FROM inbox WHERE repo_id = ? AND json_type(data, '$.receipt') = 'object' ORDER BY created_at, comment_id
    `).all(repoId).map(row => document<InboxItem>(row)!)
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

  /** Writes a command Neon gives itself: the poll may have read its comment first, as text that asks for nothing. */
  putInbox(item: InboxItem): void {
    if (!this.addInbox(item)) this.saveInbox(item)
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

  listRunsForIssue(repoId: number, issueNumber: number): Run[] {
    return this.db.prepare(`
      SELECT data FROM runs WHERE repo_id = ? AND issue_number = ? ORDER BY created_at, run_id
    `).all(repoId, issueNumber).map(row => document<Run>(row)!)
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
    this.db.prepare('INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?)').run(
      attempt.attemptId, attempt.runId, attempt.startedAt, attempt.endedAt ?? null, JSON.stringify(attempt),
      attempt.slot ?? null,
    )
  }

  /** First free worker slot of a kind below its cap; claim it with `addAttempt` in the same transaction. */
  freeSlot(kind: SlotKind, cap: number): string | undefined {
    const taken = new Set(this.db.prepare(`
      SELECT slot FROM attempts WHERE ended_at IS NULL AND slot IS NOT NULL
    `).all().map(row => row.slot as string))
    for (let index = 0; index < cap; index++) {
      if (!taken.has(`${kind}:${index}`)) return `${kind}:${index}`
    }
    return undefined
  }

  saveAttempt(attempt: Attempt): void {
    const result = this.db.prepare(`
      UPDATE attempts SET ended_at = ?, data = ?
      WHERE attempt_id = ? AND run_id = ? AND started_at = ? AND slot IS ?
        AND (ended_at IS NULL OR ended_at = ?)
    `).run(
      attempt.endedAt ?? null, JSON.stringify(attempt), attempt.attemptId, attempt.runId,
      attempt.startedAt, attempt.slot ?? null, attempt.endedAt ?? null,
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
    `).run(commentId, publishedAt, runId, ordinalOf(questionId, 'Q'), commentId, publishedAt)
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
      `).run(commentId, createdAt, answer, runId, ordinalOf(questionId, 'Q'), createdAt, createdAt, commentId)
      if (result.changes !== 1) return false
      delete run.questionId
      delete run.nextAt
      this.saveRun({ ...run, status: 'queued', updatedAt: Math.max(run.updatedAt, createdAt) })
      return true
    })
  }

  openDecision(run: Run, text: string, options: string[], createdAt: number): Decision {
    return this.tx(() => {
      const row = this.db.prepare(`
        SELECT coalesce(max(ordinal), 0) AS last FROM decisions WHERE repo_id = ? AND issue_number = ?
      `).get(run.repoId, run.issueNumber)
      const ordinal = (row?.last as number) + 1
      this.db.prepare(`
        INSERT INTO decisions (repo_id, issue_number, ordinal, run_id, text, options, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(run.repoId, run.issueNumber, ordinal, run.runId, text, JSON.stringify(options), createdAt)
      return this.getDecision(run.repoId, run.issueNumber, `D${ordinal}`)!
    })
  }

  getDecision(repoId: number, issueNumber: number, decisionId: string): Decision | undefined {
    const row = this.db.prepare(`
      SELECT * FROM decisions WHERE repo_id = ? AND issue_number = ? AND ordinal = ?
    `).get(repoId, issueNumber, ordinalOf(decisionId, 'D'))
    return row && decisionFromRow(row)
  }

  listDecisions(runId: string): Decision[] {
    return this.db.prepare('SELECT * FROM decisions WHERE run_id = ? ORDER BY ordinal').all(runId).map(decisionFromRow)
  }

  answerDecision(decision: Decision, commentId: number, answeredAt: number, option: string): void {
    const result = this.db.prepare(`
      UPDATE decisions SET answer_comment_id = ?, answered_at = ?, option = ?
      WHERE repo_id = ? AND issue_number = ? AND ordinal = ? AND answer_comment_id IS NULL
    `).run(commentId, answeredAt, option, decision.repoId, decision.issueNumber, ordinalOf(decision.decisionId, 'D'))
    if (result.changes !== 1) throw new Error('Unknown or already answered decision')
  }

  calibration(repoId: number): 'on' | 'off' | undefined {
    return this.db.prepare('SELECT setting FROM calibration WHERE repo_id = ?').get(repoId)?.setting as 'on' | 'off' | undefined
  }

  setCalibration(repoId: number, setting: 'on' | 'off', at: number, actor: string): void {
    this.db.prepare(`
      INSERT INTO calibration VALUES (?, ?, ?, ?)
      ON CONFLICT (repo_id) DO UPDATE SET setting = excluded.setting, changed_at = excluded.changed_at, actor = excluded.actor
    `).run(repoId, setting, at, actor)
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

  /** Effects GitHub has not confirmed yet, those waiting for a retry included. */
  unsentEffects(): Effect[] {
    return this.listEffects(Number.MAX_SAFE_INTEGER)
  }

  /** Runs with a comment GitHub has not confirmed yet, those waiting for a retry included. */
  runsWithUnsentComments(): Set<string> {
    return new Set(this.unsentEffects().filter(({ type }) => type === 'comment' || type === 'evidence').map(({ runId }) => runId))
  }

  listBlockedEffects(runId: string): Effect[] {
    return this.db.prepare("SELECT * FROM outbox WHERE run_id = ? AND status = 'blocked' ORDER BY action_key").all(runId).map(effectFromRow)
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

  /**
   * Appends one journal event. Data is redacted before it is written. With a source key already
   * recorded, the existing event is returned and nothing is written: a replayed input is idempotent.
   */
  appendEvent(input: EventInput): NeonEvent {
    return this.tx(() => {
      if (input.sourceKey !== undefined) {
        const existing = this.db.prepare('SELECT * FROM events WHERE source_key = ?').get(input.sourceKey)
        if (existing) return eventFromRow(existing)
      }
      const stream = input.runId !== undefined ? 'run:' + input.runId
        : input.repoId !== undefined ? 'repo:' + input.repoId : 'global'
      const last = this.db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM events WHERE stream = ?').get(stream)
      const seq = (last?.seq as number) + 1
      const data = redactValue(input.data ?? {})
      const eventId = randomUUID()
      const result = this.db.prepare(`
        INSERT INTO events (event_id, schema_version, stream, seq, repo_id, issue_number, run_id, parent_run_id,
          step_id, attempt_id, actor, at, type, source_key, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventId, eventSchemaVersion, stream, seq, input.repoId ?? null, input.issueNumber ?? null,
        input.runId ?? null, input.parentRunId ?? null, input.stepId ?? null, input.attemptId ?? null,
        input.actor, input.at, input.type, input.sourceKey ?? null, JSON.stringify(data),
      )
      return eventFromRow(this.db.prepare('SELECT * FROM events WHERE id = ?').get(result.lastInsertRowid)!)
    })
  }

  listEvents(filter: { runId?: string; repoId?: number; issueNumber?: number; runless?: boolean } = {}): NeonEvent[] {
    const clauses: string[] = []
    const values: (string | number)[] = []
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?')
      values.push(filter.runId)
    }
    if (filter.repoId !== undefined) {
      clauses.push('repo_id = ?')
      values.push(filter.repoId)
    }
    if (filter.issueNumber !== undefined) {
      clauses.push('issue_number = ?')
      values.push(filter.issueNumber)
    }
    if (filter.runless) clauses.push('run_id IS NULL')
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''
    return this.db.prepare(`SELECT * FROM events ${where} ORDER BY id`).all(...values).map(eventFromRow)
  }

  getControl(): Control {
    const row = this.db.prepare('SELECT * FROM control WHERE id = 1').get()!
    const control: Control = { paused: row.paused === 1, changedAt: row.changed_at as number }
    if (row.reason !== null) control.reason = row.reason as string
    if (row.actor !== null) control.actor = row.actor as string
    return control
  }

  /** Changes the operator pause and journals it; returns false when it was already in that state. */
  setPaused(paused: boolean, at: number, actor: string, reason: string, repoId?: number): boolean {
    return this.tx(() => {
      if (this.getControl().paused === paused) return false
      this.db.prepare('UPDATE control SET paused = ?, changed_at = ?, reason = ?, actor = ? WHERE id = 1')
        .run(paused ? 1 : 0, at, reason, actor)
      this.appendEvent({ type: paused ? 'control.paused' : 'control.resumed', at, actor, repoId, data: { reason } })
      return true
    })
  }

  /** Records a typed step output (redacted); a replay of the same content returns the same identifier. */
  addArtifact(input: Omit<Artifact, 'artifactId' | 'contentHash'>): string {
    const content = redactValue(input.content)
    const contentHash = createHash('sha256').update(canonical(content)).digest('hex')
    const artifactId = [input.runId, input.stepId, input.attemptId ?? '-', input.schema, contentHash.slice(0, 16)].join(':')
    this.db.prepare(`
      INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (artifact_id) DO NOTHING
    `).run(
      artifactId, input.runId, input.stepId, input.attemptId ?? null, input.role, input.roleVersion,
      input.schema, contentHash, input.createdAt, JSON.stringify(content),
    )
    return artifactId
  }

  listArtifacts(runId: string): Artifact[] {
    return this.db.prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at, artifact_id').all(runId)
      .map(row => {
        const artifact: Artifact = {
          artifactId: row.artifact_id as string, runId: row.run_id as string, stepId: row.step_id as string,
          role: row.role as string, roleVersion: row.role_version as string, schema: row.schema as string,
          contentHash: row.content_hash as string, createdAt: row.created_at as number,
          content: JSON.parse(row.content as string) as unknown,
        }
        if (row.attempt_id !== null) artifact.attemptId = row.attempt_id as string
        return artifact
      })
  }

  /**
   * Reserves one unit of an effect budget atomically (BEGIN IMMEDIATE serializes every writer, other
   * processes included). Uncertain effects keep counting; only a release frees the unit.
   */
  reserveBudget(request: BudgetRequest): BudgetDecision {
    return this.tx(() => {
      const existing = this.db.prepare(`
        SELECT status FROM budget_reservations WHERE repo_id = ? AND kind = ? AND key = ?
      `).get(request.repoId, request.kind, request.key)
      const count = (sql: string, ...values: (string | number)[]) =>
        this.db.prepare(sql).get(...values)?.total as number
      const inWindow = request.window ? count(`
        SELECT count(*) AS total FROM budget_reservations
        WHERE repo_id = ? AND kind = ? AND status <> 'released' AND reserved_at > ?
      `, request.repoId, request.kind, request.at - request.window.ms) : 0
      const inLot = request.lot !== undefined ? count(`
        SELECT count(*) AS total FROM budget_reservations
        WHERE repo_id = ? AND kind = ? AND status <> 'released' AND lot = ?
      `, request.repoId, request.kind, request.lot) : 0
      if (existing && existing.status !== 'released') return { granted: true, existing: true, inWindow, inLot }
      const granted = (!request.window || inWindow < request.window.max)
        && (request.lotMax === undefined || inLot < request.lotMax)
      if (!granted) return { granted, existing: false, inWindow, inLot }
      this.db.prepare(`
        INSERT INTO budget_reservations VALUES (?, ?, ?, ?, ?, ?, 'reserved')
        ON CONFLICT (repo_id, kind, key) DO UPDATE SET status = 'reserved', reserved_at = excluded.reserved_at
      `).run(request.repoId, request.kind, request.key, request.lot ?? null, request.runId ?? null, request.at)
      return { granted, existing: false, inWindow: inWindow + 1, inLot: request.lot !== undefined ? inLot + 1 : 0 }
    })
  }

  /** Reserves every unit or none: the first refusal rolls back the units reserved before it and is returned. */
  reserveBudgets(requests: BudgetRequest[]): BudgetDecision | undefined {
    let refusal: BudgetDecision | undefined
    try {
      this.tx(() => {
        for (const request of requests) {
          const decision = this.reserveBudget(request)
          if (!decision.granted) {
            refusal = decision
            throw new Error('budget refused')
          }
        }
      })
    } catch (error) {
      if (!refusal) throw error
    }
    return refusal
  }

  settleBudget(repoId: number, kind: string, key: string, status: Exclude<BudgetStatus, 'reserved'>): void {
    const result = this.db.prepare(`
      UPDATE budget_reservations SET status = ? WHERE repo_id = ? AND kind = ? AND key = ?
    `).run(status, repoId, kind, key)
    if (result.changes !== 1) throw new Error('Unknown budget reservation')
  }

  addLot(lot: Lot): void {
    this.db.prepare('INSERT INTO lots VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      lot.repoId, lot.lot, lot.version, lot.runId, lot.status, lot.hash, lot.createdAt, JSON.stringify(lot),
    )
  }

  /** First preparation of the request a run belongs to; a story has the one of its lot. */
  instructionOf(run: Run): string {
    const prepared = run.story ? this.getRun(this.getLot(run.repoId, run.story.lot, run.story.version)!.runId)! : run
    return prepared.instruction ?? prepared.runId
  }

  getLot(repoId: number, lot: string, version: number): Lot | undefined {
    return document<Lot>(this.db.prepare(`
      SELECT data FROM lots WHERE repo_id = ? AND lot = ? AND version = ?
    `).get(repoId, lot, version))
  }

  latestLot(repoId: number, lot: string): Lot | undefined {
    return document<Lot>(this.db.prepare(`
      SELECT data FROM lots WHERE repo_id = ? AND lot = ? ORDER BY version DESC LIMIT 1
    `).get(repoId, lot))
  }

  listLots(repoId: number, status: LotStatus): Lot[] {
    return this.db.prepare('SELECT data FROM lots WHERE repo_id = ? AND status = ? ORDER BY created_at, lot').all(repoId, status)
      .map(row => document<Lot>(row)!)
  }

  /** Lots whose issues are taken: the latest proposals, and approved or done lots until the promotion closes their issues. */
  lotsHoldingIssues(repoId: number): Lot[] {
    return this.db.prepare(`
      SELECT data FROM lots AS held
      WHERE repo_id = ? AND (status IN ('approved', 'done') OR (status IN ('proposing', 'proposed')
        AND version = (SELECT max(version) FROM lots WHERE repo_id = held.repo_id AND lot = held.lot)))
      ORDER BY created_at, lot
    `).all(repoId).map(row => document<Lot>(row)!)
  }

  lotOfRun(runId: string): Lot | undefined {
    return document<Lot>(this.db.prepare(`
      SELECT data FROM lots WHERE run_id = ? ORDER BY version DESC LIMIT 1
    `).get(runId))
  }

  /** Records issue numbers, the approval and the status; the approved fields, hence the hash, never change. */
  saveLot(lot: Lot): void {
    const result = this.db.prepare(`
      UPDATE lots SET status = ?, data = ?
      WHERE repo_id = ? AND lot = ? AND version = ? AND run_id = ? AND hash = ? AND created_at = ?
    `).run(lot.status, JSON.stringify(lot), lot.repoId, lot.lot, lot.version, lot.runId, lot.hash, lot.createdAt)
    if (result.changes !== 1) throw new Error('Unknown lot or changed lot identity')
  }
}
