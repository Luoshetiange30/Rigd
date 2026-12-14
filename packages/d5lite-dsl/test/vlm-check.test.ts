import assert from "node:assert/strict";
import { link, mkdir, symlink, unlink, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { PluginHost } from "@rigd/smart-loop";
import { analyzePngBuffer, analyzePngFile, createOpenAIVlmEvaluator, createVlmSelfCheckPlugin, encodeRgbPng } from "../src/index.js";

const png = encodeRgbPng(2, 1, Buffer.from([0, 0, 0, 255, 255, 255]));
const pass = { lighting: 5, composition: 4, moodMatch: 4, exposure: 5, overallPass: true, patchHints: ["reduce light"] };
async function file(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "png-"));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, "preview.png");
  await writeFile(path, png);
  return path;
}

function fixture(color: number, rows: Buffer, width = 2, height = 2) {
  const header = Buffer.from(png.subarray(0, 33));
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[25] = color;
  header.writeUInt32BE(crc32(header.subarray(12, 29)), 29);
  const compressed = deflateSync(rows);
  const data = Buffer.alloc(12 + compressed.length);
  data.writeUInt32BE(compressed.length);
  data.write("IDAT", 4);
  data.set(compressed, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return Buffer.concat([header, data, png.subarray(-12)]);
}

test("exact contrast and clipping thresholds", async t => {
  const stats = await analyzePngFile(await file(t));
  assert(Object.isFrozen(stats));
  assert.deepEqual(stats, { width: 2, height: 1, pixelCount: 2, meanLuminance: 127.5,
    stdDevContrast: 127.5, blownHighlightPct: 50, crushedShadowPct: 50 });
  const bounds = analyzePngBuffer(fixture(0, Buffer.from([0, 10, 250]), 2, 1));
  assert.equal(bounds.blownHighlightPct + bounds.crushedShadowPct, 0);
  assert.equal(analyzePngBuffer(encodeRgbPng(1, 1, Buffer.from([255, 0, 0]))).meanLuminance, 54.213);
});

for (const [color, channels] of [[0, 1], [2, 3], [4, 2], [6, 4]]) {
  test("all five filters reconstruct color type " + color, () => {
    // Decoded rows [10,30], [20,50].
    const residuals = [[20, 50], [20, 30], [10, 20], [15, 25], [10, 20]];
    const pixel = (n: number) => Array(channels).fill(n);
    for (const [filter, [a, b]] of residuals.entries()) {
      const stats = analyzePngBuffer(fixture(color, Buffer.from([0, ...pixel(10), ...pixel(30), filter, ...pixel(a), ...pixel(b)])));
      assert.equal(stats.meanLuminance, 27.5);
      assert.equal(stats.stdDevContrast, Math.sqrt(218.75));
    }
  });
}

test("rejects invalid signatures, CRCs, headers, color, filters, dimensions, truncation and deflate bombs", () => {
  const corrupt = Buffer.from(png);
  corrupt[20] ^= 1;
  for (const bad of [Buffer.alloc(10), corrupt, png.subarray(0, -12), png.subarray(0, -1),
    Buffer.concat([png, png]), fixture(3, Buffer.alloc(6)), fixture(0, Buffer.from([5, 0, 0, 0, 0, 0])),
    fixture(0, Buffer.alloc(3)), fixture(0, Buffer.alloc(1), 0), fixture(0, Buffer.alloc(1), 16385),
    fixture(0, Buffer.alloc(1), 8192, 8192), fixture(6, Buffer.alloc(1024 * 1024))]) {
    assert.throws(() => analyzePngBuffer(bad));
  }
  assert.throws(() => encodeRgbPng(1, 1, Buffer.alloc(2)));
});

test("threshold overrides overallPass, reflection is exact, bounded and reset per turn", async t => {
  const host = new PluginHost();
  const path = await file(t);
  const rounds: number[] = [];
  const approved: number[] = [];
  await host.use(createVlmSelfCheckPlugin({ goal: "warm", maxVisualRounds: 2,
    capturePreview({ round }) { rounds.push(round); return path; },
    async evaluator() { return { ...pass, exposure: rounds.length <= 2 ? 3 : 5 }; },
    onApprovedVisual({ turnId }) { approved.push(turnId); },
  }));
  const stop = (turnId: number) => host.hooks.run("agent/turn-stopping", { reason: "completed", turnId, step: 1 });
  await host.hooks.run("agent/turn-stopping", { reason: "max_steps", turnId: 1, step: 1 });
  const feedback = (await stop(1)).continueWith!;
  for (const term of ['"lighting":5', '"composition":4', '"moodMatch":4', '"exposure":3', "reduce light",
    '"meanLuminance":127.5', '"stdDevContrast":127.5', '"blownHighlightPct":50', '"crushedShadowPct":50']) {
    assert(feedback.includes(term));
  }
  assert.equal((await stop(1)).continueWith, undefined);
  await stop(1);
  await stop(2);
  assert.deepEqual(rounds, [0, 1, 0]);
  assert.deepEqual(approved, [2]);
  await host.disposeAll();
});

test("capture and invalid evaluation fail open with diagnostics, abort propagates", async t => {
  const path = await file(t);
  const host = new PluginHost();
  const messages: string[] = [];
  await host.use(createVlmSelfCheckPlugin({ goal: "test", capturePreview({ round }) {
    if (!round) throw new Error("capture");
    return path;
  }, evaluator: async () => ({ ...pass, lighting: 4.5 }), onDiagnostic: message => messages.push(message) }));
  const stop = () => host.hooks.run("agent/turn-stopping", { reason: "completed", turnId: 1, step: 1 });
  assert.equal((await stop()).continueWith, undefined);
  assert.equal((await stop()).continueWith, undefined);
  assert.equal(messages.length, 2);
  await host.hooks.run("agent/pre-step", { turnId: 1, step: 2, signal: AbortSignal.abort(), tier: "fast" });
  await assert.rejects(stop(), /abort/i);
  await host.disposeAll();
});

test("multimodal evaluator sends measured PNG with stats and validates response", async t => {
  const imagePath = await file(t);
  const input = { imagePath, stats: analyzePngBuffer(png), round: 0, goal: "daylight", signal: new AbortController().signal };
  let reply: unknown = pass;
  const evaluate = createOpenAIVlmEvaluator({ baseUrl: "https://example.invalid/v1/", apiKey: "fake", model: "mock",
    async fetch(url, options) {
      assert.equal(url, "https://example.invalid/v1/chat/completions");
      const [text, image] = JSON.parse(String(options?.body)).messages[0].content;
      assert.match(text.text, /daylight.*meanLuminance/);
      assert.equal(image.image_url.url, "data:image/png;base64," + png.toString("base64"));
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    } });
  assert.deepEqual(await evaluate(input), pass);
  for (const invalid of [{ lighting: 0 }, { moodMatch: 6 }, { composition: 1.5 }, { exposure: "4" },
    { patchHints: [3] }, { overallPass: 1 }]) {
    reply = { ...pass, ...invalid };
    await assert.rejects(evaluate(input), /rubric/);
  }
});

test("preview rejects traversal, hard links, file symlinks, junctions and out-of-root files", async t => {
  const path = await file(t);
  const dir = dirname(path);
  const root = join(dir, "allowed");
  await mkdir(root);
  const other = join(root, "preview.png");
  await link(path, other);
  await assert.rejects(analyzePngFile(path), /link/);
  await assert.rejects(analyzePngFile(other, root), /link/);
  await unlink(other);
  await assert.rejects(analyzePngFile(path, root), /Outside/);
  await assert.rejects(analyzePngFile(root + "/../preview.png"), /traversal/);
  await assert.rejects(analyzePngFile(path + "\0"), /Invalid/);
  try {
    await symlink(path, other, "file");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("Windows denied file symlink creation. Exercising a junction at the leaf instead.");
    // Windows without CreateSymbolicLink privilege still supports junction reparse points.
    await symlink(dir, other, "junction");
  }
  await assert.rejects(analyzePngFile(other), /link/);
  const escape = join(root, "escape");
  await symlink(dir, escape, "junction");
  await assert.rejects(analyzePngFile(join(escape, "preview.png"), root), /junction/);
  await assert.rejects(analyzePngFile(join(escape, "preview.png"), escape), /junction/);
  const messages: string[] = [];
  const host = new PluginHost();
  let evaluated = false;
  await host.use(createVlmSelfCheckPlugin({ previewRoot: root, goal: "safe", capturePreview: () => path,
    evaluator: async () => { evaluated = true; return pass; }, onDiagnostic: msg => messages.push(msg) }));
  await host.hooks.run("agent/turn-stopping", { turnId: 1, step: 1, reason: "completed" });
  assert.match(messages[0], /Outside/);
  assert(!evaluated);
  await host.disposeAll();
});

test("PLTE accepted only once before IDAT for RGB(A), between one and 256 entries", () => {
  function palette(length: number) {
    const bytes = Buffer.alloc(12 + length);
    bytes.writeUInt32BE(length);
    bytes.write("PLTE", 4);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), length + 8);
    return bytes;
  }
  const insert = (base: Buffer, data: Buffer, offset = 33) =>
    Buffer.concat([base.subarray(0, offset), data, base.subarray(offset)]);
  for (const size of [3, 768]) assert.deepEqual(analyzePngBuffer(insert(png, palette(size))), analyzePngBuffer(png));
  for (const size of [0, 1, 4, 769, 771]) assert.throws(() => analyzePngBuffer(insert(png, palette(size))), /palette/);
  for (const color of [0, 4]) {
    assert.throws(() => analyzePngBuffer(insert(fixture(color, Buffer.alloc(10)), palette(3))), /palette/);
  }
  assert.throws(() => analyzePngBuffer(insert(insert(png, palette(3)), palette(3))), /palette/);
  assert.throws(() => analyzePngBuffer(insert(png, palette(3), png.length - 12)), /palette/);
});

test("evaluator bounds requests and sanitizes transport, HTTP and malformed response errors", async t => {
  const imagePath = await file(t);
  const input = { imagePath, png, goal: "test", round: 0, stats: analyzePngBuffer(png), signal: new AbortController().signal };
  const apiKey = "synthetic-secret";
  const raw = "sensitive body " + apiKey;
  const make = (fetch: typeof globalThis.fetch) => createOpenAIVlmEvaluator({
    baseUrl: "https://example.invalid", model: "test", apiKey, timeoutMs: 50, fetch,
  });
  for (const evaluate of [make(async () => { throw new Error(raw); }), make(async () => new Response(raw, { status: 500 })),
    make(async () => new Response(raw)), make(async () => Response.json({ choices: [{ message: { content: raw } }] }))]) {
    await assert.rejects(evaluate(input), (error: Error) => {
      assert.doesNotMatch(error.message, /synthetic-secret|sensitive body/);
      return true;
    });
  }
  const timer = setTimeout(() => {}, 2000);
  try {
    const slow = make(async () => new Promise<Response>(() => {}));
    await assert.rejects(slow(input), /timeout/);
    const controller = new AbortController();
    const waiting = slow({ ...input, signal: controller.signal });
    controller.abort(new Error("caller stopped"));
    await assert.rejects(waiting, /caller stopped/);
  } finally { clearTimeout(timer); }
});

test("interleaved turns retain independent signals and rounds, evaluator AbortError fails open", async t => {
  const path = await file(t);
  const host = new PluginHost();
  const seen: number[][] = [];
  const messages: string[] = [];
  await host.use(createVlmSelfCheckPlugin({ goal: "test", maxVisualRounds: 2,
    capturePreview({ turnId, round }) { seen.push([turnId, round]); return path; },
    evaluator: async () => { throw new DOMException("remote abort", "AbortError"); },
    onDiagnostic: msg => messages.push(msg) }));
  const stop = (turnId: number) => host.hooks.run("agent/turn-stopping", { reason: "completed", step: 1, turnId });
  const controller = new AbortController();
  for (const turnId of [1, 2]) {
    await host.hooks.run("agent/pre-step", { step: 1, tier: "fast", turnId,
      signal: turnId === 1 ? controller.signal : new AbortController().signal });
    assert.equal((await stop(turnId)).continueWith, undefined);
  }
  controller.abort();
  await assert.rejects(stop(1), /abort/i);
  await stop(2);
  await stop(2);
  assert.deepEqual(seen, [[1, 0], [2, 0], [2, 1]]);
  assert.equal(messages.length, 3);
  await host.disposeAll();
});

test("visual diagnostics never echo evaluator credentials or response text", async t => {
  const imagePath = await file(t);
  const host = new PluginHost();
  const diagnostics: string[] = [];
  await host.use(createVlmSelfCheckPlugin({ goal: "test", capturePreview: () => imagePath,
    previewRoot: dirname(imagePath), onDiagnostic: text => diagnostics.push(text),
    evaluator: createOpenAIVlmEvaluator({ baseUrl: "https://example.invalid", apiKey: "fake-key", model: "mock",
      fetch: async () => new Response("private response fake-key") }) }));
  await host.hooks.run("agent/turn-stopping", { step: 1, reason: "completed", turnId: 1 });
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /Invalid visual rubric/);
  assert.doesNotMatch(diagnostics[0], /fake-key|private response/);
  await host.disposeAll();
});
