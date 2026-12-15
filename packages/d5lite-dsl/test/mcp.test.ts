import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { PluginHost } from "@rigd/smart-loop";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createD5LitePlugin, D5LiteCliClient, createMcpClientPlugin, McpStdioServer } from "../src/index.js";

async function fixture(t: TestContext) {
  const host = new PluginHost();
  const client = new PluginHost();
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  await host.use({ name: "test", setup(ctx) {
    for (const name of ["write", "echo", "delay"]) ctx.registerTool({
      name, description: name, executionMode: name === "write" ? "write" : "readonly", parameters: { type: "object" },
      async execute(args, { signal }) {
        assert(Object.isFrozen(args));
        if (name === "delay") {
          waiting.resolve();
          await new Promise<void>(resolve => signal.addEventListener("abort", () => { cancelled.resolve(); resolve(); }));
        }
        return args;
      },
      output: { validate: v => v, render: (_, v) => [{ type: "text", text: JSON.stringify(v) }] },
    });
    ctx.registerGuard(({ call }) => call.name === "write" ? { kind: "ask", reason: "requires approval" } : undefined);
  } });
  const server = new McpStdioServer({ host, input, output, maxLineBytes: 512 }).start();
  t.after(async () => { server.close(); await client.disposeAll(); await host.disposeAll(); });
  return { host, client, input, output, server, waiting, cancelled };
}

test("framing, notifications, sorted definitions and JSON-RPC error codes", async t => {
  const { input, output, host, server } = await fixture(t);
  const frames: any[] = [];
  output.on("data", b => frames.push(JSON.parse(b)));
  input.write("bad\n{}\n" + " ".repeat(520));
  input.write('{"method":"ping"}\n');
  const request = (method: string, params?: unknown, id?: number) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  request("notifications/initialized");
  request("ping");
  request("initialize", {}, 0);
  request("tools/list", {}, 1);
  request("missing", {}, 2);
  request("tools/call", { name: "bad" }, 3);
  request("tools/call", { name: "echo", arguments: [] }, 4);
  request("ping", {}, 5);
  assert.deepEqual(frames.slice(0, 3).map(r => r.error.code), [-32700, -32600, -32600]);
  assert.equal(frames[3].id, 0);
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(frames[3].result.serverInfo.version, pkg.version);
  assert.equal(frames[3].result.protocolVersion, "2025-03-26");
  assert.deepEqual(frames[4].result.tools.map((r: any) => r.name), ["delay", "echo", "write"]);
  assert.deepEqual(frames.slice(5, 8).map(r => r.error.code), [-32601, -32602, -32602]);
  assert.deepEqual(frames[8].result, {});
  await host.use({ name: "fault", setup(ctx) {
    ctx.registerTool({ ...host.tools[0], name: "fault", isAvailable() { throw new Error("private"); } });
  } });
  request("tools/list", {}, 6);
  assert.equal(frames[9].error.code, -32603);
  server.close();
  assert.equal(input.listenerCount("data"), 0);
});

test("MCP round-trip preserves hints only by policy and cannot bypass server approval", async t => {
  const { client, input, output } = await fixture(t);
  await client.use(createMcpClientPlugin({ input: output, output: input, allowReadOnly: ["echo", "write"] }));
  assert.deepEqual(client.tools.map(tool => tool.executionMode), ["write", "readonly", "write"]);
  const [echo, denied] = await client.createPipeline().run([
    { name: "echo", id: "1", args: { data: "ok" } }, { name: "write", id: "2", args: {} },
  ], new AbortController().signal);
  assert(echo.ok && Object.isFrozen(echo.value));
  assert.equal(echo.content[0].text, '{"data":"ok"}');
  assert(!denied.ok && denied.error.includes("requires approval"));
});

for (const mode of ["abort", "timeout", "dispose"]) test("pending MCP call on " + mode, async t => {
  const { client, input, output, waiting, cancelled } = await fixture(t);
  await client.use(createMcpClientPlugin({ input: output, output: input, timeoutMs: mode === "timeout" ? 80 : 3000 }));
  assert(client.tools.every(tool => tool.executionMode === "write"));
  const controller = new AbortController();
  const pending = client.createPipeline().run([{ name: "delay", args: {}, id: "1" }], controller.signal);
  await waiting.promise;
  if (mode === "dispose") await client.disposeAll();
  if (mode === "abort") controller.abort();
  const [result] = await pending;
  assert(!result.ok);
  assert.match(result.error, /closed|abort|timeout/i);
  await cancelled.promise;
  await client.disposeAll();
  assert.equal(output.listenerCount("data"), 0);
});

test("correlates reversed replies by id and rejects a stalled handshake", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const client = new PluginHost();
  await assert.rejects(client.use(createMcpClientPlugin({ input, output, timeoutMs: 20 })), /timeout/);
  assert.equal(input.listenerCount("data"), 0);
  const requests: any[] = [];
  const send = (id: number, result: object) => input.write(JSON.stringify({ id, jsonrpc: "2.0", result }) + "\n");
  const wire = new PassThrough();
  wire.on("data", b => {
    const req = JSON.parse(b);
    if (req.method === "initialize") send(req.id, { protocolVersion: "2025-03-26" });
    if (req.method === "tools/list") send(req.id, { tools: [{ name: "x", inputSchema: {}, annotations: { readOnlyHint: true } }] });
    if (req.method === "tools/call") requests.push(req);
  });
  await client.use(createMcpClientPlugin({ input, output: wire, timeoutMs: 1000, allowReadOnly: ["x"] }));
  const pending = client.createPipeline().run(["a", "b"].map(id => ({ id, name: "x", args: { id } })), new AbortController().signal);
  await setImmediate();
  for (const req of requests.reverse()) send(req.id, { content: [{ type: "text", text: req.params.arguments.id }] });
  assert.deepEqual((await pending).map(r => r.content[0].text), ["a", "b"]);
  await client.disposeAll();
});

test("spawned stdio child handshake and disposal", async () => {
  const host = new PluginHost();
  await host.use(createMcpClientPlugin({ command: process.execPath, args: ["-e",
    "require('readline').createInterface({input:process.stdin}).on('line', line => {" +
    "const {id,method}=JSON.parse(line); if(id) console.log(JSON.stringify({jsonrpc:'2.0',id," +
    "result:method==='initialize'?{protocolVersion:'2025-03-26'}:{tools:[]}}))})"] }));
  await host.disposeAll();
});

test("server signal closes listeners and cancels pipeline execution", async t => {
  const { input, output, host, server, waiting, cancelled } = await fixture(t);
  server.close();
  const controller = new AbortController();
  new McpStdioServer({ host, input, output, signal: controller.signal }).start();
  input.write(JSON.stringify({ jsonrpc: "2.0", id: "a", method: "tools/call", params: { name: "delay" } }) + "\n");
  await waiting.promise;
  controller.abort();
  await cancelled.promise;
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(output.readableLength, 0);
});

test("global scheduler overlaps reads, serializes writes and bounds cancellable waiting calls", async t => {
  const host = new PluginHost();
  const input = new PassThrough(), output = new PassThrough();
  const started: string[] = [];
  const gates = Array.from({ length: 7 }, () => Promise.withResolvers<void>());
  const replies: any[] = [];
  output.on("data", b => replies.push(JSON.parse(b)));
  await host.use({ name: "scheduling", setup(ctx) {
    for (const name of ["read", "write"]) ctx.registerTool({ name, description: name, parameters: {},
      executionMode: name === "read" ? "readonly" : "write",
      async execute(args) { started.push(name + args.id); await gates[args.id].promise; return true; },
      output: { validate: v => v, render: () => [] },
    });
  } });
  const server = new McpStdioServer({ host, input, output, maxConcurrentReads: 2, maxQueueDepth: 3 }).start();
  t.after(async () => { server.close(); await host.disposeAll(); });
  const call = (id: number, name: string) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name, arguments: { id } } }) + "\n");
  call(0, "read");
  call(1, "read");
  call(2, "write");
  call(3, "write");
  call(4, "read");
  call(5, "read");
  assert.equal(replies[0].error.code, -32000);
  input.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":4}}\n');
  call(6, "read");
  await setImmediate();
  assert.deepEqual(started, ["read0", "read1"]);
  gates[1].resolve();
  await setImmediate();
  assert.equal(started.length, 2);
  gates[0].resolve();
  await setImmediate();
  assert.deepEqual(started, ["read0", "read1", "write2"]);
  gates[2].resolve();
  await setImmediate();
  assert.deepEqual(started, ["read0", "read1", "write2", "write3"]);
  server.close();
  gates[3].resolve();
  await setImmediate();
  assert.equal(started.length, 4);
  assert(!replies.some(r => r.id === 4 || r.id === 6));
});

test("unexpected child exit and premature EOF reject pending MCP initialization", async () => {
  const host = new PluginHost();
  await assert.rejects(host.use(createMcpClientPlugin({ command: process.execPath, args: ["-e", "process.exit(3)"] })), /closed/);
  const input = new PassThrough(), output = new PassThrough();
  const connecting = host.use(createMcpClientPlugin({ input, output }));
  input.end();
  await assert.rejects(connecting, /closed/);
  await host.disposeAll();
});

test("delayed EPIPE after server close or plugin disposal remains handled", async () => {
  for (const serverSide of [true, false]) {
    const input = new PassThrough(), host = new PluginHost();
    const writes = Promise.withResolvers<(error: Error) => void>();
    const output = new Writable({ write(_, __, done) { writes.resolve(done); } });
    const closed = new Promise<void>(resolve => output.once("close", resolve));
    if (serverSide) {
      const server = new McpStdioServer({ host, input, output }).start();
      input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      server.close();
    } else {
      const connected = host.use(createMcpClientPlugin({ input, output }));
      input.write('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}\n');
      await setImmediate();
      input.write('{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n');
      await connected;
      await host.disposeAll();
    }
    await setImmediate();
    assert(output.listenerCount("error") > 0);
    (await writes.promise)(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    await closed;
    await setImmediate();
    assert.equal(output.listenerCount("error"), 0);
  }
});

test("stalled MCP output pauses incoming requests until drain and releases the byte budget", async () => {
  const input = new PassThrough();
  const replies: number[] = [];
  const callbacks: (() => void)[] = [];
  const output = new Writable({ highWaterMark: 1, write(chunk, _, done) {
    replies.push(JSON.parse(chunk).id);
    callbacks.push(done);
  } });
  const server = new McpStdioServer({ host: new PluginHost(), input, output, maxPendingBytes: 48 }).start();
  input.write('{"jsonrpc":"2.0","method":"ping","id":1}\n');
  assert(input.isPaused());
  input.write('{"jsonrpc":"2.0","method":"ping","id":2}\n');
  await setImmediate();
  assert.deepEqual(replies, [1]);
  callbacks.shift()!();
  await setImmediate();
  assert.deepEqual(replies, [1, 2]);
  assert(input.isPaused());
  callbacks.shift()!();
  await setImmediate();
  assert(!input.isPaused());
  assert.equal(output.listenerCount("drain"), 0);
  server.close();
});

test("a burst in one input chunk closes a stalled MCP transport before overflowing its UTF-8 budget", async () => {
  const input = new PassThrough();
  const id = "界".repeat(8);
  const request = JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n";
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\n");
  const callbacks: (() => void)[] = [];
  const output = new Writable({ highWaterMark: 1, write(_, __, done) { callbacks.push(done); } });
  const server = new McpStdioServer({ host: new PluginHost(), input, output, maxPendingBytes: 2 * bytes - 1 }).start();
  input.write(request.repeat(10));
  assert.equal(output.writableLength, bytes);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(output.listenerCount("drain"), 0);
  assert(input.isPaused());
  callbacks.shift()!();
  await setImmediate();
  assert(input.isPaused());
  assert.equal(output.listenerCount("error"), 0);
  server.close();
});

test("client rejects an over-budget handshake without writing a partial frame", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const host = new PluginHost();
  await assert.rejects(host.use(createMcpClientPlugin({ input, output, maxPendingBytes: 8 })), /closed/);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(output.readableLength, 0);
  await host.disposeAll();
});

test("MCP lists eight D5 tools and transmits compact and spilled content", async t => {
  const workDir = await mkdtemp(join(tmpdir(), "mcp-d5-"));
  const host = new PluginHost();
  const client = new D5LiteCliClient({ workDir, cliPath: "mock", async runner(_, args) {
    const operation = args[2] === "large" ? "x".repeat(2000) : "small";
    return { stdout: JSON.stringify({ operation, docsRoot: "noise" }), exitCode: 0, truncated: false, stderr: "" };
  } });
  await host.use(createD5LitePlugin({ client, workDir, maxRenderBytes: 1024 }));
  const input = new PassThrough(), output = new PassThrough();
  const server = new McpStdioServer({ host, input, output }).start();
  t.after(async () => { server.close(); await host.disposeAll(); await rm(workDir, { recursive: true }); });
  async function request(method: string, params = {}) {
    const response = once(output, "data");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
    return JSON.parse((await response)[0]).result;
  }
  const { tools } = await request("tools/list");
  assert.equal(tools.length, 8);
  assert.equal(tools.find((tool: { name: string }) => tool.name === "d5_workflow_apply").annotations.readOnlyHint, false);
  const help = async (operation: string) =>
    (await request("tools/call", { name: "d5_help", arguments: { operation } })).content[0].text;
  assert.equal(await help("small"), '{"ok":true,"operation":"small"}');
  const text = await help("large");
  assert(JSON.parse(text).spilled && Buffer.byteLength(text) <= 1024);
});
