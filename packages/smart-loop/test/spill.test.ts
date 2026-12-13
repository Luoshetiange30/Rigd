import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { attachSpillHandler, createReadSpillTool, ToolPipeline, WaterfallBus, type RegisteredTool } from "../src/index.js";

const signal = new AbortController().signal;
const echo: RegisteredTool = {
  name: "echo", executionMode: "readonly", description: "echo", parameters: {},
  execute: args => args, output: { validate: value => value,
    render: (_, text) => [{ type: "text", text }], presentationMeta: () => ({ label: "echo" }) },
};

test("spill validates options and preserves small output, metadata and unique full files", async t => {
  const directory = await mkdtemp(join(tmpdir(), "spill-"));
  t.after(() => rm(directory, { recursive: true }));
  const spill = { directory, sessionId: "demo", maxChars: 1024, headLines: 2, tailLines: 2 };
  for (const invalid of [{ maxChars: 0 }, { headLines: -1 }, { tailLines: 1.2 }, { sessionId: "../escape" }]) {
    assert.throws(() => new ToolPipeline({ tools: [], spill: { ...spill, ...invalid } }));
  }
  const pipeline = new ToolPipeline({ tools: [echo, createReadSpillTool(directory)], spill });
  const report = Array.from({ length: 400 }, (_, i) => "row " + (i + 1) + " \u2605").join("\n");
  const giant = "begin" + "a".repeat(100_000) + "end";
  const [small, big, line] = await pipeline.run(["a".repeat(1024), report, giant]
    .map(args => ({ id: "../../same", name: "echo", args })), signal);
  assert.equal(small.content[0].text.length, 1024);
  assert.deepEqual(small.presentationMeta, { label: "echo" });
  const { path } = big.presentationMeta?.spill as { path: string };
  assert.ok(Object.isFrozen(big.presentationMeta?.spill));
  assert.deepEqual(big.presentationMeta, { label: "echo", spill: { path, totalBytes: Buffer.byteLength(report),
    totalLines: 400, totalChars: report.length, truncated: true } });
  assert.equal(await readFile(path, "utf8"), report);
  assert.match(big.content[0].text, /^row 1 .\nrow 2 .\n.*read_spill.*\nrow 399 .\nrow 400 .$/);
  assert.ok(big.content[0].text.includes(path));
  const other = (line.presentationMeta?.spill as { path: string }).path;
  assert.notEqual(other, path);
  assert.equal(await readFile(other, "utf8"), giant);
  assert.ok(line.content[0].text.length < 1024);
  assert.match(line.content[0].text, /^begin.*\n.*totalLines=1,.*\n.*end$/);
  const [read] = await pipeline.run([{ id: "read", name: "read_spill", args: { path, startLine: 201, limitLines: 2 } }], signal);
  assert.ok(read.ok);
  assert.deepEqual(read.value, { path, startLine: 201, endLine: 202, totalLines: 400, truncated: true,
    content: "row 201 \u2605\nrow 202 \u2605" });
  assert.equal(read.content[0].text, "201: row 201 \u2605\n202: row 202 \u2605");
});

test("shared hooks never share spills and an attached spill handler can be removed", async t => {
  const directory = await mkdtemp(join(tmpdir(), "local-spills-"));
  t.after(() => rm(directory, { recursive: true }));
  const hooks = new WaterfallBus();
  const spill = { directory, sessionId: "a", maxChars: 512 };
  const a = new ToolPipeline({ tools: [echo], hooks, spill });
  const b = new ToolPipeline({ tools: [echo], hooks });
  const run = async (pipeline: ToolPipeline, args: string) =>
    (await pipeline.run([{ id: "call", name: "echo", args }], signal))[0];
  const text = "B".repeat(4000);
  assert.equal((await run(b, text)).content[0].text, text);
  assert.deepEqual(await readdir(directory), []);
  const unsubscribe = attachSpillHandler(b, { ...spill, sessionId: "b" });
  await Promise.all([run(a, "A".repeat(4000)), run(b, text)]);
  unsubscribe();
  assert.equal((await run(b, text)).content[0].text, text);
  for (const id of ["a", "b"]) {
    assert.deepEqual(await readdir(join(directory, id)), ["call.txt"]);
    assert.equal(await readFile(join(directory, id, "call.txt"), "utf8"), id.toUpperCase().repeat(4000));
  }
});

test("atomic publication preserves collisions and removes temporary files after link failure", async t => {
  const directory = await mkdtemp(join(tmpdir(), "atomic-spills-"));
  t.after(() => rm(directory, { recursive: true }));
  const session = join(directory, "demo");
  await mkdir(session);
  await writeFile(join(session, "call.txt"), "prior");
  const pipeline = new ToolPipeline({ tools: [echo], spill: { directory, sessionId: "demo", maxChars: 512 } });
  const call = { id: "call", name: "echo", args: "a".repeat(3000) };
  assert.ok((await pipeline.run([call], signal))[0].ok);
  assert.equal(await readFile(join(session, "call.txt"), "utf8"), "prior");
  assert.equal(await readFile(join(session, "call-1.txt"), "utf8"), call.args);
  const link = t.mock.method(fs, "link", async () => { throw new Error("publication failed"); });
  const [failed] = await pipeline.run([call], signal);
  link.mock.restore();
  assert.ok(!failed.ok && failed.error === "publication failed");
  assert.deepEqual((await readdir(session)).sort(), ["call-1.txt", "call.txt"]);
});

test("spill rejects replaced root and session directories before creating outside files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "spill-swap-"));
  t.after(() => rm(dir, { recursive: true }));
  const outside = join(dir, "outside");
  await mkdir(outside);
  for (const swap of ["session", "root"]) {
    const directory = join(dir, swap);
    const pipeline = new ToolPipeline({ tools: [echo], spill: { directory, sessionId: "demo", maxChars: 512 } });
    const call = { id: "call", name: "echo", args: "x".repeat(3000) };
    assert.ok((await pipeline.run([call], signal))[0].ok);
    const replaced = swap === "root" ? directory : join(directory, "demo");
    await fs.rename(replaced, replaced + "-original");
    await symlink(outside, replaced, process.platform === "win32" ? "junction" : "dir");
    const [failed] = await pipeline.run([call], signal);
    assert.ok(!failed.ok && failed.errorCode === "tool_post_execute" && /symlink/.test(failed.error));
    assert.deepEqual(await readdir(outside), []);
  }
});

test("a directory swap during a collision blocks link retry and cleanup through the junction", async t => {
  const dir = await mkdtemp(join(tmpdir(), "spill-retry-"));
  t.after(() => rm(dir, { recursive: true }));
  const directory = join(dir, "root");
  const session = join(directory, "demo");
  const outside = join(dir, "outside");
  await mkdir(outside);
  const pipeline = new ToolPipeline({ tools: [echo], spill: { directory, sessionId: "demo", maxChars: 512 } });
  let sentinel = "";
  const link = t.mock.method(fs, "link", async (temp: string) => {
    await fs.rename(session, session + "-original");
    await symlink(outside, session, process.platform === "win32" ? "junction" : "dir");
    sentinel = join(outside, basename(temp));
    await writeFile(sentinel, "keep");
    throw Object.assign(new Error("collision"), { code: "EEXIST" });
  });
  const [failed] = await pipeline.run([{ id: "call", name: "echo", args: "x".repeat(3000) }], signal);
  assert.equal(link.mock.callCount(), 1);
  link.mock.restore();
  assert.ok(!failed.ok && /symlink/.test(failed.error));
  assert.equal(await readFile(sentinel, "utf8"), "keep");
  assert.deepEqual(await readdir(outside), [basename(sentinel)]);
});

test("read_spill enforces ranges, relative containment, absolute containment and real paths", async t => {
  const dir = await mkdtemp(join(tmpdir(), "spill-"));
  t.after(() => rm(dir, { recursive: true }));
  const root = join(dir, "inside");
  await mkdir(root);
  await writeFile(join(dir, "outside.txt"), "private");
  await writeFile(join(root, "file.txt"), "ok");
  await symlink(dir, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const tool = createReadSpillTool(root);
  const read = async (path: string, startLine?: number, limitLines?: number) =>
    tool.output.validate(await tool.execute({ path, startLine, limitLines }, { signal }));
  assert.equal((await read("file.txt")).content, "ok");
  for (const path of ["../outside.txt", join(dir, "outside.txt"), "escape/outside.txt", "a/../file.txt"]) {
    await assert.rejects(read(path), /outside spill directory/);
  }
  await assert.rejects(read("file.txt", 0), /startLine/);
  await assert.rejects(read("file.txt", 1, 501), /limitLines/);
  assert.throws(() => tool.output.validate({}), /Invalid/);
});
