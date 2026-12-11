import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { AnthropicProvider, JsonlTracer, MockProvider, OpenAICompatProvider,
  ProviderRouter, SmartAgentLoop, ToolPipeline, type ProviderAdapter, type RegisteredTool,
  type SmartAgentLoopOptions, type ToolDefinition } from "./index.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

async function loadEnv(): Promise<void> {
  for (const relativePath of ["../../.env", "../../../../.env"]) {
    let text: string;
    try {
      text = await readFile(new URL(relativePath, import.meta.url), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const [key, value] of Object.entries(parseEnv(text))) process.env[key] ??= value;
  }
}

function sampleTool(name: string, executionMode: "readonly" | "write",
  execute: ToolDefinition<unknown, string>["execute"], description = "Run " + name): ToolDefinition<unknown, string> {
  return {
    name, description, executionMode, parameters: { type: "object", properties: {}, additionalProperties: false },
    execute, output: {
      validate(value) {
        if (typeof value !== "string") throw new TypeError("Expected a string");
        return value;
      },
      render: (_, value) => [{ type: "text", text: value }],
    },
  };
}

function tracedLoop(label: string, options: SmartAgentLoopOptions) {
  const tracer = new JsonlTracer(label + "-" + randomUUID(), repoRoot + ".rigd/traces");
  const loop = new SmartAgentLoop({ ...options, sessionId: tracer.sessionId, onSessionEvent: async event => {
    await tracer.append(event);
    await options.onSessionEvent?.(event);
  } });
  return { loop, tracer };
}

async function barrier(): Promise<void> {
  const schedule = [
    ["read_a", "readonly", 120], ["query_scene", "readonly", 30], ["write_a", "write", 80],
    ["read_b", "readonly", 50], ["run_test", "readonly", 60],
  ] as const;
  const timeline = new Map<string, { start: number; end: number }>();
  const order: string[] = [];
  const started = performance.now();
  const tools = schedule.map(([name, mode, delay]) => sampleTool(name, mode, async (_, { signal }) => {
    const start = performance.now() - started;
    await setTimeout(delay, undefined, { signal });
    timeline.set(name, { start, end: performance.now() - started });
    return name + " done";
  }));
  const provider = new MockProvider("barrier-mock", [
    { chunks: schedule.map(([name], index) => ({ type: "tool-call", call: { id: String(index), name, args: {} } })) },
    { chunks: [{ type: "text", text: "All tools finished." }] },
  ]);
  const { loop, tracer } = tracedLoop("barrier", {
    router: new ProviderRouter({ fast: [provider] }), pipeline: new ToolPipeline({ tools }),
    onSessionEvent(event) { if (event.type === "tool/result") order.push(event.result.call.name); },
  });
  await loop.run("Run the mixed tool batch.");
  const wave = (name: string) => {
    const timing = timeline.get(name);
    assert.ok(timing, name + " executed");
    return timing;
  };
  assert.ok(Math.max(wave("read_a").start, wave("query_scene").start) < Math.min(wave("read_a").end, wave("query_scene").end));
  assert.ok(wave("write_a").start >= Math.max(wave("read_a").end, wave("query_scene").end));
  assert.ok(Math.min(wave("read_b").start, wave("run_test").start) >= wave("write_a").end);
  assert.ok(Math.max(wave("read_b").start, wave("run_test").start) < Math.min(wave("read_b").end, wave("run_test").end));
  assert.deepEqual(order, schedule.map(([name]) => name));
  for (const names of [["read_a", "query_scene"], ["write_a"], ["read_b", "run_test"]]) {
    console.log(names.map(name => name + " " + wave(name).start.toFixed(1) + "-" + wave(name).end.toFixed(1) + "ms").join(" | "));
  }
  console.log("Verified model-order tool/result: " + order.join(" -> "));
  console.log(tracer.formatTurnSummary(1));
  console.log("Trace: " + tracer.path);
}

async function circuitBreaker(): Promise<void> {
  const results = [];
  for (const enabled of [false, true]) {
    const label = enabled ? "on" : "off";
    const provider = new MockProvider("circuit-mock", (_, index) => ({ chunks: [
      { type: "tool-call", call: { id: String(index), name: "always_fail", args: {} } },
      { type: "usage", usage: { inputTokens: 100, outputTokens: 10 } },
    ] }));
    const { loop, tracer } = tracedLoop("circuit-breaker-" + label, {
      router: new ProviderRouter({ fast: [provider] }), maxSteps: 6, circuitBreaker: enabled,
      pipeline: new ToolPipeline({ tools: [sampleTool("always_fail", "readonly", () => {
        throw Object.assign(new Error("Deterministic failure"), { code: "demo_failure" });
      })] }),
    });
    const [summary] = await loop.run("Run the failing tool.");
    assert.equal(summary.stopReason, enabled ? "circuit_breaker" : "max_steps");
    assert.equal(summary.steps, enabled ? 3 : 6);
    results.push({ mode: label, steps: summary.steps, tokens: summary.inputTokens + summary.outputTokens,
      stopReason: summary.stopReason, trace: tracer.path });
  }
  console.table(results.map(({ trace: _trace, ...row }) => row));
  for (const row of results) console.log("Trace (" + row.mode + "): " + row.trace);
}

async function live(prompt: string): Promise<void> {
  await loadEnv();
  const env = process.env;
  if (!env.DEEPSEEK_API_KEY) {
    console.log("Set DEEPSEEK_API_KEY in packages/smart-loop/.env or the repo root .env before running --live. See packages/smart-loop/.env.example.");
    return;
  }
  const fallbacks: ProviderAdapter[] = [];
  if (env.OPENAI_API_KEY) fallbacks.push(new OpenAICompatProvider({
    id: "openai", apiKey: env.OPENAI_API_KEY, baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    model: env.OPENAI_MODEL || "gpt-4.1-mini",
  }));
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_MODEL) fallbacks.push(new AnthropicProvider({
    id: "anthropic", apiKey: env.ANTHROPIC_API_KEY, baseUrl: env.ANTHROPIC_BASE_URL || "https://api.anthropic.com",
    model: env.ANTHROPIC_MODEL,
  }));
  const deepseek = (tier: "fast" | "strong", model: string) => new OpenAICompatProvider({
    id: "deepseek-" + tier, apiKey: env.DEEPSEEK_API_KEY!, baseUrl: env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
    model, sendReasoning: tier === "strong",
  });
  const router = new ProviderRouter({
    fast: [deepseek("fast", env.DEEPSEEK_FAST_MODEL || env.DEEPSEEK_MODEL || "deepseek-chat"), ...fallbacks],
    strong: [deepseek("strong", env.DEEPSEEK_STRONG_MODEL || env.DEEPSEEK_MODEL || "deepseek-reasoner"), ...fallbacks],
  });
  let revision = 0;
  const tools: RegisteredTool[] = [
    sampleTool("read_counter", "readonly", () => String(revision), "Read the in-memory demo counter."),
    sampleTool("increment_counter", "write", () => String(++revision), "Increment the in-memory demo counter."),
  ];
  const { loop, tracer } = tracedLoop("live", {
    router, pipeline: new ToolPipeline({ tools }),
    onLiveEvent(event) {
      if (event.type === "agent/assistant-stream" && event.chunk.type === "text") process.stdout.write(event.chunk.text);
    },
    onSessionEvent(event) {
      if (event.type === "assistant/attempt") console.error("\n" + event.provider + ": " + event.error);
    },
  });
  const cancel = () => { loop.interrupt(); };
  process.on("SIGINT", cancel);
  try {
    const [summary] = await loop.run(prompt);
    console.log("\n" + tracer.formatTurnSummary(1));
    console.log("Trace: " + tracer.path);
    if (summary.stopReason === "request_error") process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
  }
}

const args = process.argv.slice(2);
try {
  if (args[0] === "--exp" && args[1] === "barrier" && args.length === 2) await barrier();
  else if (args[0] === "--exp" && args[1] === "circuit-breaker" && args.length === 2) await circuitBreaker();
  else if (args[0] === "--live" && (args.length === 1 || (args.length === 3 && args[1] === "--prompt"))) {
    await live(args[2] ?? "Read the demo counter, increment it once, and report the new value.");
  } else {
    console.error('Usage: demo --exp barrier|circuit-breaker or demo --live [--prompt "..."]');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}

