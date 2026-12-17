import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  BaseCheckpointSaver, getCheckpointId, WRITES_IDX_MAP,
  type Checkpoint, type CheckpointListOptions, type CheckpointMetadata,
  type CheckpointTuple, type ChannelVersions, type PendingWrite, type SerializerProtocol
} from "@langchain/langgraph-checkpoint";

type Config = CheckpointTuple["config"];

function namespace(value: unknown) {
  if (value == null) return "";
  if (typeof value !== "string") throw new TypeError("checkpoint_ns must be a string");
  return value;
}

function key(config: Config) {
  const { thread_id, checkpoint_ns = "" } = config.configurable ?? {};
  if (!thread_id) throw new Error("Missing thread_id");
  return [thread_id, namespace(checkpoint_ns)] as const;
}

function configFor(thread_id: string, checkpoint_ns: string, checkpoint_id: string): Config {
  return { configurable: { thread_id, checkpoint_ns, checkpoint_id } };
}

export class NodeSqliteCheckpointer extends BaseCheckpointSaver {
  private readonly connection: DatabaseSync;

  constructor(filename: string, serde?: SerializerProtocol) {
    super(serde);
    this.connection = new DatabaseSync(filename);
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS checkpoints (
          thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '',
          checkpoint_id TEXT NOT NULL, parent_checkpoint_id TEXT,
          type TEXT NOT NULL, checkpoint BLOB NOT NULL, metadata BLOB NOT NULL,
          created_at INTEGER NOT NULL, PRIMARY KEY(thread_id, checkpoint_ns, checkpoint_id)
        );
        CREATE TABLE IF NOT EXISTS checkpoint_writes (
          thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '',
          checkpoint_id TEXT NOT NULL, task_id TEXT NOT NULL, idx INTEGER NOT NULL,
          channel TEXT NOT NULL, type TEXT NOT NULL, value BLOB NOT NULL,
          task_path TEXT NOT NULL DEFAULT '',
          PRIMARY KEY(thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
        );
      `);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private get db() {
    if (!this.connection.isOpen) throw new Error("Checkpointer is closed");
    return this.connection;
  }

  close() { if (this.connection.isOpen) this.connection.close(); }
  [Symbol.dispose]() { this.close(); }

  // Never await inside a transaction on the shared synchronous connection.
  private transaction(write: (db: DatabaseSync) => void) {
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      write(db);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async put(config: Config, checkpoint: Checkpoint, metadata: CheckpointMetadata, _versions: ChannelVersions = {}) {
    const keys = key(config);
    const [type, data] = await this.serde.dumpsTyped(checkpoint);
    const [metaType, meta] = await this.serde.dumpsTyped(metadata);
    this.transaction(db => {
      db.prepare("INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?,?,?,?)")
        .run(...keys, checkpoint.id, getCheckpointId(config) || null,
          JSON.stringify([type, metaType]), data, meta, Date.now());
    });
    return configFor(...keys, checkpoint.id);
  }

  async putWrites(config: Config, writes: PendingWrite[], taskId: string, taskPath = "") {
    const keys = key(config);
    const id = getCheckpointId(config);
    if (!id) throw new Error("Missing checkpoint_id");
    const rows = await Promise.all(writes.map(async ([channel, value], i) => {
      const idx = Object.hasOwn(WRITES_IDX_MAP, channel) ? WRITES_IDX_MAP[channel] : i;
      return [idx, channel, ...await this.serde.dumpsTyped(value)] as const;
    }));
    this.transaction(db => {
      for (const row of rows) {
        // Special channels (resume, interrupt, errors) replace prior values on retry.
        const conflict = row[0] < 0 ? "REPLACE" : "IGNORE";
        db.prepare(`INSERT OR ${conflict} INTO checkpoint_writes VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(...keys, id, taskId, ...row, taskPath);
      }
    });
  }

  async deleteThread(threadId: string) {
    this.transaction(db => {
      db.prepare("DELETE FROM checkpoint_writes WHERE thread_id=?").run(threadId);
      db.prepare("DELETE FROM checkpoints WHERE thread_id=?").run(threadId);
    });
  }

  async getTuple(config: Config): Promise<CheckpointTuple | undefined> {
    const [thread_id, checkpoint_ns] = key(config);
    for await (const tuple of this.list({ configurable: {
      thread_id, checkpoint_ns, checkpoint_id: getCheckpointId(config) || undefined
    } }, { limit: 1 })) return tuple;
  }

  async *list(config: Config, { before, filter, limit }: CheckpointListOptions = {}): AsyncGenerator<CheckpointTuple> {
    const db = this.db;
    const conditions = ["1"];
    const args: string[] = [];
    for (const field of ["thread_id", "checkpoint_ns", "checkpoint_id"]) {
      const raw = config.configurable?.[field];
      const value = field === "checkpoint_ns" && raw !== undefined ? namespace(raw) : raw;
      if (value != null) {
        conditions.push(field + " = ?");
        args.push(value);
      }
    }
    if (before && getCheckpointId(before)) {
      conditions.push("checkpoint_id < ?");
      args.push(getCheckpointId(before));
    }
    if (limit !== undefined && limit <= 0) return;
    const sql = "SELECT * FROM checkpoints WHERE " + conditions.join(" AND ") +
      " ORDER BY checkpoint_id DESC" + (!filter && limit !== undefined ? " LIMIT ?" : "");
    const rows = db.prepare(sql).all(...args, ...(!filter && limit !== undefined ? [limit] : []));
    let count = 0;
    for (const row of rows) {
      const [type, metaType] = JSON.parse(String(row.type));
      const metadata = await this.serde.loadsTyped(metaType, row.metadata as Uint8Array);
      if (filter && Object.entries(filter).some(([k, v]) => !isDeepStrictEqual(metadata[k], v))) continue;
      const keys = [String(row.thread_id), String(row.checkpoint_ns)] as const;
      const id = String(row.checkpoint_id);
      const writes = this.db.prepare(`SELECT * FROM checkpoint_writes
        WHERE thread_id=? AND checkpoint_ns=? AND checkpoint_id=? ORDER BY task_path, task_id, idx`).all(...keys, id);
      yield {
        config: configFor(...keys, id), metadata,
        checkpoint: await this.serde.loadsTyped(type, row.checkpoint as Uint8Array),
        parentConfig: row.parent_checkpoint_id ? configFor(...keys, String(row.parent_checkpoint_id)) : undefined,
        pendingWrites: await Promise.all(writes.map(async w => [
          String(w.task_id), String(w.channel), await this.serde.loadsTyped(String(w.type), w.value as Uint8Array)
        ] as [string, string, unknown]))
      };
      if (limit !== undefined && ++count >= limit) return;
    }
  }
}
