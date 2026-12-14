import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import type { Readable, Writable } from "node:stream";
import { deepFreeze, scrubEnv, type PluginHost, type RigdPlugin, type ToolPipeline } from "@rigd/smart-loop";
import { object, positive, type JsonObject } from "./internal.js";

const defaultMaxPendingBytes = 4 * 1024 * 1024;
const protocolVersion = "2025-03-26";
const { name, version } = JSON.parse(readFileSync(findPackageJSON("./", import.meta.url)!, "utf8"));
const info = { name, version };

// Writable callbacks may precede the corresponding 'error' event. Keep the listener
// through that event even if the peer disconnects or the plugin is already disposed.
class Writer {
  private pendingBytes = 0;
  private paused = false;
  private disposed = false;
  constructor(private readonly input: Readable, private readonly stream: Writable,
    private readonly maxPendingBytes: number, private readonly close: () => void) {
    stream.on("error", close).once("close", this.closed);
  }
  private readonly drain = () => {
    this.paused = false;
    if (!this.disposed) this.input.resume();
  };
  private readonly closed = () => {
    this.stream.off("error", this.close);
    this.close();
  };
  private detachWhenIdle() {
    if (!this.disposed || this.pendingBytes) return;
    setImmediate(() => {
      if (!this.stream.destroyed || this.stream.closed) {
        this.stream.off("error", this.close).off("close", this.closed);
      }
    });
  }
  dispose() {
    this.disposed = true;
    this.stream.off("drain", this.drain);
    this.detachWhenIdle();
  }
  send(value: JsonObject) {
    if (this.disposed) return;
    if (!this.stream.writable) { this.close(); return; }
    const frame = JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";
    // Already-running calls and multiple frames in one chunk can still produce replies while paused.
    const bytes = Buffer.byteLength(frame);
    if (this.pendingBytes + bytes > this.maxPendingBytes) { this.close(); return; }
    this.pendingBytes += bytes;
    const done = (error?: Error | null) => {
      this.pendingBytes -= bytes;
      if (error) this.close();
      this.detachWhenIdle();
    };
    try {
      if (!this.stream.write(frame, done) && !this.paused && !this.disposed) {
        this.paused = true;
        this.stream.once("drain", this.drain);
        this.input.pause();
      }
    } catch { done(new Error("MCP write failed")); }
  }
}

interface Ticket {
  read: boolean;
  grant: () => void;
  cancel: () => void;
}

class Scheduler {
  private readonly queue: Ticket[] = [];
  private readers = 0;
  private writing = false;
  constructor(private readonly limit: number, private readonly depth: number) {
    positive(limit);
    if (!Number.isSafeInteger(depth) || depth < 0) throw new RangeError("Invalid MCP queue depth");
  }
  private available(read: boolean) {
    return !this.writing && (read ? this.readers < this.limit : !this.readers);
  }
  private pump() {
    while (this.queue.length && this.available(this.queue[0].read)) this.queue.shift()!.grant();
  }
  acquire(read: boolean, signal: AbortSignal) {
    if ((this.queue.length || !this.available(read)) && this.queue.length >= this.depth) return;
    return new Promise<(() => void) | null>(resolve => {
      const ticket: Ticket = {
        read,
        grant: () => {
          signal.removeEventListener("abort", ticket.cancel);
          if (read) this.readers++;
          else this.writing = true;
          resolve(() => {
            if (read) this.readers--;
            else this.writing = false;
            this.pump();
          });
        },
        cancel: () => {
          this.queue.splice(this.queue.indexOf(ticket), 1);
          resolve(null);
          this.pump();
        },
      };
      signal.addEventListener("abort", ticket.cancel, { once: true });
      this.queue.push(ticket);
      this.pump();
    });
  }
}
type Id = string | number;
const validId = (v: unknown): v is Id => typeof v === "string" || typeof v === "number" && Number.isSafeInteger(v);

// Discard the entire oversized frame, including any suffix that looks like a request.
function listen(input: Readable, writer: Writer, limit: number, receive: (line: string | null) => void, close: () => void) {
  positive(limit);
  let bytes = Buffer.alloc(Math.min(limit, 4096));
  let used = 0;
  let overflow = false;
  function read(chunk: Buffer | string) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let start = 0; start < buffer.length;) {
      const end = buffer.indexOf(10, start);
      const part = buffer.subarray(start, end < 0 ? undefined : end);
      if (!overflow) {
        if (used + part.length > limit) overflow = true;
        else {
          if (used + part.length > bytes.length) {
            const larger = Buffer.alloc(Math.min(limit, Math.max(used + part.length, bytes.length * 2)));
            bytes.copy(larger, 0, 0, used);
            bytes = larger;
          }
          part.copy(bytes, used);
          used += part.length;
        }
      }
      if (end < 0) break;
      const line = overflow ? null : bytes.toString("utf8", 0, used);
      overflow = false;
      used = 0;
      start = end + 1;
      receive(line);
    }
  }
  input.on("end", close).on("close", close).on("error", close);
  input.on("data", read);
  input.resume();
  return () => {
    input.off("data", read).off("end", close).off("close", close).off("error", close);
    writer.dispose();
    if (!input.listenerCount("data")) input.pause();
  };
}

export interface McpServerOptions {
  host: PluginHost;
  maxConcurrentReads?: number;
  maxQueueDepth?: number;
  pipeline?: ToolPipeline;
  input?: Readable;
  output?: Writable;
  maxLineBytes?: number;
  maxPendingBytes?: number;
  signal?: AbortSignal;
}

export class McpStdioServer {
  private readonly pipeline: ToolPipeline;
  private writer!: Writer;
  private readonly scheduler: Scheduler;
  private readonly active = new Map<Id, AbortController>();
  private closed = false;
  private detach?: () => void;

  constructor(private readonly options: McpServerOptions) {
    this.pipeline = options.pipeline ?? options.host.createPipeline();
    this.scheduler = new Scheduler(options.maxConcurrentReads ?? 4, options.maxQueueDepth ?? 64);
  }

  start() {
    if (this.closed || this.detach) return this;
    const { input = process.stdin, maxLineBytes = 1024 * 1024, signal } = this.options;
    if (signal?.aborted) { this.close(); return this; }
    positive(maxLineBytes);
    const maxPendingBytes = positive(this.options.maxPendingBytes ?? defaultMaxPendingBytes);
    signal?.addEventListener("abort", this.close, { once: true });
    this.writer = new Writer(input, this.options.output ?? process.stdout, maxPendingBytes, this.close);
    this.detach = listen(input, this.writer, maxLineBytes, line => {
      void this.handle(line).catch(this.close);
    }, this.close);
    return this;
  }

  readonly close = () => {
    this.closed = true;
    this.detach?.();
    this.options.signal?.removeEventListener("abort", this.close);
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  };

  private async handle(line: string | null) {
    if (this.closed) return;
    let id: Id | null = null;
    const error = (code: number, message: string) => this.writer.send({ id, error: { code, message } });
    if (line === null) return error(-32600, "Request too large");
    let request: unknown;
    try { request = JSON.parse(line); } catch { return error(-32700, "Parse error"); }
    if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
      || ("id" in request && !validId(request.id))) return error(-32600, "Invalid request");
    const { method, params = {} } = request;
    if (!validId(request.id)) {
      if (method === "notifications/cancelled" && object(params) && validId(params.requestId)) {
        this.active.get(params.requestId)?.abort();
      }
      return;
    }
    id = request.id;
    if (this.active.has(id)) return error(-32600, "Duplicate request id");
    if (!object(params)) return error(-32602, "Invalid params");
    const reply = (result: unknown) => { if (!this.closed) this.writer.send({ id, result }); };
    try {
      switch (method) {
        case "initialize": return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo: info });
        case "ping": return reply({});
        case "tools/list": {
          const modes = new Map(this.options.host.tools.map(t => [t.name, t.executionMode]));
          return reply({ tools: this.pipeline.definitions.map(({ name, description, parameters }) => ({
            name, description, inputSchema: parameters, annotations: { readOnlyHint: modes.get(name) === "readonly" },
          })) });
        }
        case "tools/call": {
          const { name, arguments: args = {} } = params;
          if (typeof name !== "string" || !object(args) || !this.pipeline.definitions.some(t => t.name === name)) {
            return error(-32602, "Invalid tool name or arguments");
          }
          const controller = new AbortController();
          this.active.set(id, controller);
          const tool = this.options.host.tools.find(t => t.name === name);
          const slot = this.scheduler.acquire(tool?.executionMode === "readonly", controller.signal);
          if (!slot) return error(-32000, "MCP queue full");
          const release = await slot;
          if (!release) return;
          try {
            if (controller.signal.aborted) return;
            if (!tool || !this.options.host.tools.includes(tool)) return error(-32602, "Tool registration changed");
            const [result] = await this.pipeline.run([{ id: String(id), name, args }], controller.signal);
            if (!controller.signal.aborted) reply({ content: result.content, isError: !result.ok });
          } finally { release(); }
          return;
        }
        default: return error(-32601, "Method not found");
      }
    } catch {
      if (!this.closed) error(-32603, "Internal error");
    } finally { this.active.delete(id); }
  }
}

export type McpClientOptions = {
  name?: string;
  timeoutMs?: number;
  maxLineBytes?: number;
  maxPendingBytes?: number;
  signal?: AbortSignal;
  allowReadOnly?: readonly string[];
} & ({ input: Readable; output: Writable } | {
  command: string; args?: readonly string[]; cwd?: string; extraAllowlist?: readonly string[];
});

export function createMcpClientPlugin(options: McpClientOptions): RigdPlugin {
  return { name: options.name ?? "mcp-client", async setup(ctx) {
    const timeout = positive(options.timeoutMs ?? 30000);
    const maxPendingBytes = positive(options.maxPendingBytes ?? defaultMaxPendingBytes);
    const limit = positive(options.maxLineBytes ?? 4 * 1024 * 1024);
    options.signal?.throwIfAborted();
    const child = "command" in options ? spawn(options.command, options.args ?? [], {
      windowsHide: true, shell: false, cwd: options.cwd, env: scrubEnv(process.env, options.extraAllowlist),
      stdio: ["pipe", "pipe", "ignore"],
    }) : undefined;
    const input = "input" in options ? options.input : child!.stdout;
    const output = "output" in options ? options.output : child!.stdin;
    let closed = false;
    let nextId = 0;
    const pending = new Map<number, (error?: Error, value?: unknown) => void>();
    function close() {
      if (closed) return;
      closed = true;
      detach();
      options.signal?.removeEventListener("abort", close);
      for (const finish of pending.values()) finish(new Error("MCP connection closed"));
      if (child && child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    }
    let detach = () => {};
    const writer = new Writer(input, output, maxPendingBytes, close);
    detach = listen(input, writer, limit, line => {
      if (closed) return;
      let data: unknown;
      try { data = line === null ? null : JSON.parse(line); } catch { return close(); }
      if (!object(data) || data.jsonrpc !== "2.0") return close();
      if ("method" in data) {
        if (validId(data.id)) writer.send(data.method === "ping" ? { id: data.id, result: {} }
          : { id: data.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      if (typeof data.id !== "number") return;
      const finish = pending.get(data.id);
      if (object(data.error)) finish?.(new Error(String(data.error.message)));
      else if ("result" in data) finish?.(undefined, data.result);
      else finish?.(new Error("Invalid MCP response"));
    }, close);
    ctx.onDispose(() => {
      if (!closed && output.writable) {
        for (const requestId of pending.keys()) {
          try { writer.send({ method: "notifications/cancelled", params: { requestId } }); }
          catch { break; }
        }
      }
      close();
    });
    // The owned pipes can still emit errors after the child exits.
    child?.stdout.on("error", close);
    child?.stdin.on("error", () => close());
    child?.once("error", close);
    child?.once("exit", close);
    options.signal?.addEventListener("abort", close, { once: true });

    async function request(method: string, params: JsonObject, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (closed) throw new Error("MCP connection closed");
      const id = ++nextId;
      return new Promise<unknown>((resolve, reject) => {
        function finish(error?: Error, result?: unknown) {
          pending.delete(id);
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve(result);
        }
        function cancel(error: Error) {
          finish(error);
          if (!closed) {
            try { writer.send({ method: "notifications/cancelled", params: { requestId: id } }); }
            catch { close(); }
          }
        }
        const abort = () => cancel(signal!.reason instanceof Error ? signal!.reason : new Error("MCP aborted"));
        const timer = setTimeout(() => cancel(new Error("MCP request timeout")), timeout);
        signal?.addEventListener("abort", abort, { once: true });
        pending.set(id, finish);
        try { writer.send({ id, method, params }); }
        catch (error) { finish(error as Error); }
      });
    }
    if (input.destroyed || input.readableEnded || !output.writable) close();
    const init = await request("initialize", { protocolVersion, clientInfo: info, capabilities: {} });
    if (!object(init) || init.protocolVersion !== protocolVersion) throw new Error("Unsupported MCP protocol");
    writer.send({ method: "notifications/initialized" });
    const list = await request("tools/list", {});
    if (!object(list) || !Array.isArray(list.tools)) throw new Error("Invalid MCP tools");
    for (const tool of list.tools) {
      if (!object(tool) || typeof tool.name !== "string" || !object(tool.inputSchema)) throw new Error("Invalid MCP tool");
      const name = tool.name;
      const readonly = object(tool.annotations) && tool.annotations.readOnlyHint === true && options.allowReadOnly?.includes(name);
      ctx.registerTool({ name, description: typeof tool.description === "string" ? tool.description : name,
        parameters: deepFreeze(tool.inputSchema), executionMode: readonly ? "readonly" : "write", isAvailable: () => !closed,
        async execute(args, { signal }) {
          const result = await request("tools/call", { name, arguments: args }, signal);
          if (!object(result) || !Array.isArray(result.content)) throw new Error("Invalid MCP tool result");
          if (result.isError) throw new Error(result.content.map(c => c?.text).join("\n") || "Remote tool failed");
          return result;
        },
        output: { validate: value => value, render: (_, result) => result.content.map((block: unknown) => ({
          type: "text", text: object(block) && typeof block.text === "string" ? block.text : JSON.stringify(block),
        })) },
      });
    }
  } };
}
