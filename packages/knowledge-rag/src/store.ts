import { appendFileSync, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isUtf8 } from "node:buffer";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { chunkFile, chunkOptions, positive, sha256, supported, type Chunk, type ChunkOptions } from "./chunker.js";
import { LocalDeterministicEmbedder, terms, validateVectors, type EmbeddingProvider } from "./embedder.js";

export interface IndexStats { indexedFiles: number; skipped: number; deleted: number; embeddedChunks: number }
export type RagTraceEvent = { latencyMs: number } & (
  | ({ type: "rag/index" } & IndexStats)
  | { type: "rag/search"; mode: string; bm25Candidates: number; vectorCandidates: number;
      citations: string[]; totalTokens: number }
);
export type Trace = (event: RagTraceEvent) => void;
export function emitTrace(observer: Trace | undefined, event: RagTraceEvent) {
  if (!observer) return;
  try {
    void Promise.resolve(observer(event)).catch(() => {});
  } catch {
    // Observers cannot change the outcome of a completed operation.
  }
}

export function relativePrefix(value: string) {
  if (typeof value !== "string") throw new TypeError("Invalid pathPrefix");
  const path = value.replaceAll("\\", "/");
  const parts = path.split("/").filter(part => part !== "" && part !== ".");
  if (path.startsWith("/") || /^[a-z]:/i.test(parts[0] ?? "") || path.includes("\0") || parts.includes("..")) {
    throw new RangeError("Invalid relative pathPrefix");
  }
  // Preserve directory boundaries so "src/." cannot match "src2".
  const directory = path.endsWith("/") || path.endsWith("/.");
  return parts.join("/") + (parts.length && directory ? "/" : "");
}

export const jsonlWriter = (path: string): Trace => event => appendFileSync(path, JSON.stringify(event) + "\n");
interface IndexOptions extends ChunkOptions { signal?: AbortSignal; maxFileBytes?: number }
interface StoreOptions { embedder?: EmbeddingProvider; rebuild?: boolean; onTrace?: Trace }
interface Change {
  file: string; hash: string; size: number; mtime: number; chunks: Chunk[]; vectors: Float32Array[];
}

const schema = `
  CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS files(file_path TEXT PRIMARY KEY, sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, indexed_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY AUTOINCREMENT, chunk_id TEXT UNIQUE NOT NULL,
    file_path TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE, language TEXT NOT NULL,
    symbol TEXT, heading_path TEXT, line_start INTEGER NOT NULL, line_end INTEGER NOT NULL,
    content TEXT NOT NULL, content_hash TEXT NOT NULL, token_estimate INTEGER NOT NULL, embedding BLOB NOT NULL);
  CREATE INDEX IF NOT EXISTS chunks_path ON chunks(file_path);
  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    chunk_id UNINDEXED, file_path, symbol, heading_path, search_text, tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS remove_fts AFTER DELETE ON chunks BEGIN
    DELETE FROM chunks_fts WHERE rowid=old.id;
  END;`;
const columns = `c.chunk_id chunkId, c.file_path filePath, c.language, c.symbol, c.heading_path headingPath,
  c.line_start lineStart, c.line_end lineEnd, c.content, c.content_hash contentHash, c.token_estimate tokenEstimate`;

function* walk(root: string, dir = root): Generator<string> {
  // The generator may resume after awaiting a remote embedding batch.
  if (relative(root, realpathSync.native(dir)) !== relative(root, dir)) throw new Error("Index directory changed");
  for (const name of readdirSync(dir).sort()) {
    if (/^(?:\.git|node_modules|dist|\.rigd|\.dougong|\.env.*|.*\.(?:key|pem))$/i.test(name) ||
        /[\r\n]/.test(name)) continue;
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || relative(root, realpathSync.native(path)) !== relative(root, path)) continue;
    if (stat.isDirectory()) yield* walk(root, path);
    else if (stat.isFile() && supported.test(name)) yield path;
  }
}

function readSource(path: string, root: string, limit: number) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.size > limit) return;
  const fd = openSync(path, "r");
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size ||
        relative(root, realpathSync.native(path)) !== relative(root, path)) throw new Error("Index source changed");
    const bytes = readFileSync(fd);
    if (bytes.length > limit || bytes.includes(0) || !isUtf8(bytes)) return;
    return { bytes, mtime: Number(actual.mtimeMs) };
  } finally {
    closeSync(fd);
  }
}

export function ftsQuery(query: string) {
  return [...new Set(terms(query))].slice(0, 128).map(t => '"' + t + '"').join(" OR ");
}

export class KnowledgeStore {
  private readonly db: DatabaseSync;
  readonly embedder: EmbeddingProvider;
  readonly onTrace?: Trace;
  private indexing = false;
  private closed = false;

  constructor(path: string, options: StoreOptions = {}) {
    this.embedder = options.embedder ?? new LocalDeterministicEmbedder();
    this.onTrace = options.onTrace;
    positive(this.embedder.dimensions, "dimensions");
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
      this.transaction(() => {
        this.db.exec(schema);
        if (options.rebuild) this.db.exec("DELETE FROM files; DELETE FROM chunks_fts; DELETE FROM meta;");
        if (!this.db.prepare("SELECT 1 FROM meta LIMIT 1").get()) {
          this.db.prepare("INSERT INTO meta VALUES ('schema_version','1'),('embedder_name',?),('embedder_dim',?)")
            .run(this.embedder.name, String(this.embedder.dimensions));
        }
        this.check();
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private check() {
    if (this.closed) throw new Error("KnowledgeStore closed");
    const meta = Object.fromEntries(this.db.prepare("SELECT * FROM meta").all().map(row => [row.key, row.value]));
    if (meta.schema_version !== "1" || meta.embedder_name !== this.embedder.name ||
        meta.embedder_dim !== String(this.embedder.dimensions)) throw new Error("Schema or embedder mismatch; rebuild required");
  }

  private transaction<T>(run: () => T, readOnly = false): T {
    this.db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async indexDirectory(rootDir: string, options: IndexOptions = {}): Promise<IndexStats> {
    const { signal, maxFileBytes = 512 * 1024 } = options;
    const limit = positive(maxFileBytes, "maxFileBytes");
    const chunks = chunkOptions(options);
    if (this.indexing) throw new Error("Indexing already active");
    this.indexing = true;
    try { return await this.index(rootDir, chunks, limit, signal); }
    finally { this.indexing = false; }
  }

  private async index(rootDir: string, options: ChunkOptions, limit: number, signal?: AbortSignal) {
    this.check();
    const start = performance.now();
    signal?.throwIfAborted();
    const root = realpathSync.native(rootDir);
    const version = () => this.db.prepare("PRAGMA data_version").get()!.data_version;
    const before = version();
    const remaining = new Map(this.db.prepare("SELECT file_path,sha256 FROM files").all()
      .map(row => [String(row.file_path), row.sha256]));
    const changes: Change[] = [];
    let skipped = 0, embeddedChunks = 0;
    for (const path of walk(root)) {
      await yieldTurn();
      signal?.throwIfAborted();
      const source = readSource(path, root, limit);
      if (!source) continue;
      const { bytes, mtime } = source;
      const file = relative(root, path).split(sep).join("/");
      const hash = sha256(bytes);
      const previous = remaining.get(file);
      remaining.delete(file);
      if (previous === hash) { skipped++; continue; }
      const chunks = chunkFile(file, new TextDecoder().decode(bytes), options);
      const inputs = chunks.map(c => [file, c.headingPath, c.symbol, c.content].filter(Boolean).join("\n"));
      const vectors = chunks.length ? validateVectors(await this.embedder.embed(inputs, signal),
        chunks.length, this.embedder.dimensions) : [];
      signal?.throwIfAborted();
      changes.push({ file, hash, size: bytes.length, mtime, chunks, vectors });
      embeddedChunks += chunks.length;
    }
    await yieldTurn();
    this.check();
    signal?.throwIfAborted();
    this.transaction(() => {
      if (before !== version()) throw new Error("Concurrent index change");
      const remove = this.db.prepare("DELETE FROM files WHERE file_path=?");
      for (const file of remaining.keys()) remove.run(file);
      const insertFile = this.db.prepare("INSERT INTO files VALUES (?,?,?,?,?)");
      const insert = this.db.prepare("INSERT INTO chunks VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?)");
      const fts = this.db.prepare("INSERT INTO chunks_fts(rowid,chunk_id,file_path,symbol,heading_path,search_text) VALUES(?,?,?,?,?,?)");
      for (const change of changes) {
        const { file, hash, size, mtime, chunks, vectors } = change;
        remove.run(file);
        insertFile.run(file, hash, size, mtime, Date.now());
        chunks.forEach((c, i) => {
          const { lastInsertRowid } = insert.run(c.chunkId, file, c.language, c.symbol, c.headingPath,
            c.lineStart, c.lineEnd, c.content, c.contentHash, c.tokenEstimate, Buffer.from(vectors[i].buffer,
              vectors[i].byteOffset, vectors[i].byteLength));
          const extra = terms([file, c.symbol, c.headingPath, c.content].join(" ")).join(" ");
          fts.run(lastInsertRowid, c.chunkId, file, c.symbol, c.headingPath, c.content + " " + extra);
        });
      }
      signal?.throwIfAborted();
    });
    const stats = { indexedFiles: changes.length, skipped, deleted: remaining.size, embeddedChunks };
    emitTrace(this.onTrace, { type: "rag/index", ...stats, latencyMs: performance.now() - start });
    return stats;
  }

  /** Read nearby indexed source lines without changing search rankings or token budgets. */
  precedingLines(filePath: string, beforeLine: number, limit: number): string[] {
    positive(limit, "limit");
    const rows = this.db.prepare(`SELECT line_start, content FROM chunks
      WHERE file_path = ? AND line_start < ? ORDER BY line_start DESC, line_end DESC`);
    const lines: string[] = [];
    for (const row of rows.iterate(filePath, beforeLine)) {
      const start = Number(row.line_start);
      const content = String(row.content).split("\n");
      // Overlapping chunks can repeat lines already read from a later chunk.
      for (let i = Math.min(content.length, beforeLine - start) - 1; i >= 0; i--) {
        if (content[i].trim()) lines.push(content[i]);
        if (lines.length === limit) return lines.reverse();
      }
      beforeLine = start;
    }
    return lines.reverse();
  }

  candidates(query: string | null, vector: Float32Array | null, limit: number, prefix: string) {
    // Keep both rankings on one snapshot even when another connection rebuilds the index.
    const path = relativePrefix(prefix);
    if (this.closed) throw new Error("KnowledgeStore closed");
    return this.transaction(() => {
      this.check();
      return {
        lexical: query === null ? [] : this.rankBm25(query, limit, path),
        dense: vector ? this.rankVector(vector, limit, path) : []
      };
    }, true);
  }

  bm25(query: string, limit: number, prefix = ""): Chunk[] {
    return this.candidates(query, null, limit, prefix).lexical;
  }

  vector(query: Float32Array, limit: number, prefix = ""): Chunk[] {
    return this.candidates(null, query, limit, prefix).dense;
  }

  private rankBm25(query: string, limit: number, prefix: string): Chunk[] {
    const match = ftsQuery(query);
    if (!match) return [];
    return this.db.prepare(`SELECT ${columns} FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.rowid
      WHERE chunks_fts MATCH ? AND instr(c.file_path,?)=1
      ORDER BY bm25(chunks_fts), c.chunk_id LIMIT ?`).all(match, prefix, limit) as unknown as Chunk[];
  }

  private rankVector(query: Float32Array, limit: number, prefix: string): Chunk[] {
    validateVectors([query], 1, this.embedder.dimensions);
    const norm = Math.sqrt(query.reduce((s, n) => s + n * n, 0));
    const ranked: { id: string; score: number }[] = [];
    for (const row of this.db.prepare("SELECT chunk_id, embedding FROM chunks WHERE instr(file_path,?)=1").iterate(prefix)) {
      const blob = row.embedding as Uint8Array;
      const vector = new Float32Array(blob.slice().buffer);
      if (vector.length !== query.length) throw new Error("Corrupt embedding");
      let dot = 0, squared = 0;
      for (let i = 0; i < vector.length; i++) {
        dot += query[i] * vector[i];
        squared += vector[i] ** 2;
      }
      ranked.push({ id: String(row.chunk_id), score: dot / (norm * Math.sqrt(squared) || 1) });
    }
    ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const get = this.db.prepare(`SELECT ${columns} FROM chunks c WHERE c.chunk_id=?`);
    return ranked.slice(0, limit).map(row => {
      const chunk = get.get(row.id);
      if (!chunk) throw new Error("Missing ranked chunk");
      return chunk as unknown as Chunk;
    });
  }

  close() {
    if (!this.closed) this.db.close();
    this.closed = true;
  }
  [Symbol.dispose]() { this.close(); }
}
