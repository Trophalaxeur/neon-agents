// LangGraph checkpoint saver on node:sqlite.
// Port of SqliteSaver from @langchain/langgraph-checkpoint-sqlite 1.1.1 (MIT, langchain-ai/langgraphjs),
// which needs better-sqlite3, a native module with an install script. Neon already uses node:sqlite.
// Only fresh databases are supported: no task_path column migration, no checkpoint format below v4.
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver, WRITES_IDX_MAP, compareWritesSortKeys, copyCheckpoint, writesSortKey,
  type Checkpoint, type CheckpointListOptions, type CheckpointMetadata, type CheckpointPendingWrite,
  type CheckpointTuple, type PendingWrite, type SerializerProtocol,
} from '@langchain/langgraph-checkpoint';

interface WriteColumn {
  task_id: string;
  channel: string;
  type: string | null;
  value: string | null;
  task_path: string;
  idx: number;
}

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: Uint8Array;
  metadata: Uint8Array;
  pending_writes: string;
}

const selectColumns = `
  SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata,
    (
      SELECT json_group_array(json_object(
        'task_id', pw.task_id, 'channel', pw.channel, 'type', pw.type,
        'value', CAST(pw.value AS TEXT), 'task_path', pw.task_path, 'idx', pw.idx
      ))
      FROM writes AS pw
      WHERE pw.thread_id = checkpoints.thread_id
        AND pw.checkpoint_ns = checkpoints.checkpoint_ns
        AND pw.checkpoint_id = checkpoints.checkpoint_id
    ) AS pending_writes
  FROM checkpoints`;

export class NodeSqliteSaver extends BaseCheckpointSaver {
  private readonly db: DatabaseSync;
  private readonly latest: StatementSync;
  private readonly exact: StatementSync;
  private readonly insertCheckpoint: StatementSync;
  private readonly insertWrite: Record<'OR REPLACE' | 'OR IGNORE', StatementSync>;

  constructor(path: string, serde?: SerializerProtocol) {
    super(serde);
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS checkpoints (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        type TEXT,
        checkpoint BLOB,
        metadata BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      );
      CREATE TABLE IF NOT EXISTS writes (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        task_path TEXT NOT NULL DEFAULT '',
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        type TEXT,
        value BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      );`);
    this.latest = this.db.prepare(selectColumns
      + ' WHERE thread_id = ? AND checkpoint_ns = ? ORDER BY checkpoint_id DESC LIMIT 1');
    this.exact = this.db.prepare(selectColumns + ' WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?');
    this.insertCheckpoint = this.db.prepare(`INSERT OR REPLACE INTO checkpoints
      (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const insertWrite = (conflict: string) => this.db.prepare(`INSERT ${conflict} INTO writes
      (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.insertWrite = { 'OR REPLACE': insertWrite('OR REPLACE'), 'OR IGNORE': insertWrite('OR IGNORE') };
  }

  close(): void {
    this.db.close();
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { thread_id: threadId, checkpoint_ns: ns = '', checkpoint_id: checkpointId } = config.configurable ?? {};
    if (typeof threadId !== 'string') return undefined;
    const row = (checkpointId
      ? this.exact.get(threadId, ns, checkpointId)
      : this.latest.get(threadId, ns)) as CheckpointRow | undefined;
    if (!row) return undefined;
    return this.toTuple(row, ns);
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    const { limit, before, filter } = options ?? {};
    const threadId: unknown = config.configurable?.thread_id;
    const ns: unknown = config.configurable?.checkpoint_ns;
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (typeof threadId === 'string') {
      where.push('thread_id = ?');
      args.push(threadId);
    }
    if (typeof ns === 'string') {
      where.push('checkpoint_ns = ?');
      args.push(ns);
    }
    const beforeId: unknown = before?.configurable?.checkpoint_id;
    if (typeof beforeId === 'string') {
      where.push('checkpoint_id < ?');
      args.push(beforeId);
    }
    for (const [key, value] of Object.entries(filter ?? {})) {
      if (value === undefined) continue;
      where.push('jsonb(CAST(metadata AS TEXT))->? = ?');
      args.push('$.' + key, JSON.stringify(value));
    }
    let sql = selectColumns + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY checkpoint_id DESC';
    if (limit) sql += ' LIMIT ' + Math.trunc(limit);
    for (const row of this.db.prepare(sql).all(...args) as unknown as CheckpointRow[]) {
      yield await this.toTuple(row, row.checkpoint_ns);
    }
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata): Promise<RunnableConfig> {
    const threadId: unknown = config.configurable?.thread_id;
    if (typeof threadId !== 'string' || !threadId) throw new Error('Missing thread_id in config.configurable.');
    const ns: string = config.configurable?.checkpoint_ns ?? '';
    const parentId: string | undefined = config.configurable?.checkpoint_id;
    const [[type, serializedCheckpoint], [metadataType, serializedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(copyCheckpoint(checkpoint)), this.serde.dumpsTyped(metadata),
    ]);
    if (type !== metadataType) throw new Error('Checkpoint and metadata serialized to different types.');
    this.insertCheckpoint.run(threadId, ns, checkpoint.id, parentId ?? null, type, serializedCheckpoint, serializedMetadata);
    return { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    const threadId: unknown = config.configurable?.thread_id;
    const checkpointId: unknown = config.configurable?.checkpoint_id;
    if (typeof threadId !== 'string' || typeof checkpointId !== 'string') {
      throw new Error('Missing thread_id or checkpoint_id in config.configurable.');
    }
    const ns: string = config.configurable?.checkpoint_ns ?? '';
    // Special channels (errors, interrupts) replace; regular writes keep the first value, as upstream.
    const conflict = writes.every(([channel]) => channel in WRITES_IDX_MAP) ? 'OR REPLACE' : 'OR IGNORE';
    const rows = await Promise.all(writes.map(async ([channel, value], idx) => {
      const [type, serialized] = await this.serde.dumpsTyped(value);
      return [threadId, ns, checkpointId, taskId, taskPath ?? '', WRITES_IDX_MAP[channel] ?? idx, channel, type, serialized];
    }));
    this.transaction(() => {
      for (const row of rows) this.insertWrite[conflict].run(...row);
    });
  }

  async deleteThread(threadId: string): Promise<void> {
    this.transaction(() => {
      this.db.prepare('DELETE FROM checkpoints WHERE thread_id = ?').run(threadId);
      this.db.prepare('DELETE FROM writes WHERE thread_id = ?').run(threadId);
    });
  }

  private transaction(body: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      body();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private async toTuple(row: CheckpointRow, ns: string): Promise<CheckpointTuple> {
    const columns = (JSON.parse(row.pending_writes) as WriteColumn[])
      .map((column) => ({ key: writesSortKey(column.task_path, column.task_id, column.idx), column }))
      .sort((a, b) => compareWritesSortKeys(a.key, b.key));
    const pendingWrites: CheckpointPendingWrite[] = await Promise.all(columns.map(async ({ column }) =>
      [column.task_id, column.channel, await this.serde.loadsTyped(column.type ?? 'json', column.value ?? '')]));
    const checkpoint = await this.serde.loadsTyped(row.type ?? 'json', row.checkpoint) as Checkpoint;
    if (checkpoint.v < 4) throw new Error('Checkpoint format below v4 is not supported.');
    return {
      checkpoint,
      config: { configurable: { thread_id: row.thread_id, checkpoint_ns: ns, checkpoint_id: row.checkpoint_id } },
      metadata: await this.serde.loadsTyped(row.type ?? 'json', row.metadata) as CheckpointMetadata,
      parentConfig: row.parent_checkpoint_id
        ? { configurable: { thread_id: row.thread_id, checkpoint_ns: ns, checkpoint_id: row.parent_checkpoint_id } }
        : undefined,
      pendingWrites,
    };
  }
}
