import assert from "node:assert/strict";
import { test } from "node:test";
import { SmartAgentLoop, ToolPipeline, createReadSpillTool } from "../src/index.js";
import { setTimeout } from "node:timers/promises";
import { AnthropicProvider, MockProvider, OpenAICompatProvider, ProviderError, ProviderRouter,
  type ProviderRequest, type StreamChunk } from "../src/index.js";

const request = (): ProviderRequest => ({ messages: [], tools: [], signal: new AbortController().signal });

test("stable system and sorted tool prefixes reach each model step and both HTTP adapters", async () => {
  const requests: ProviderRequest[] = [];
  const provider = new MockProvider("mock", (req, i) => {
    requests.push(req);
    return i ? { chunks: [{ type: "text", text: "ok" }] }
      : { chunks: [{ type: "tool-call", call: { id: "1", name: "missing", args: {} } }] };
  });
  const tools = ["z", "a", "B"].map(name => ({ ...createReadSpillTool("."), name }));
  const pipeline = new ToolPipeline({ tools });
  const loop = new SmartAgentLoop({ pipeline, systemPrompt: " stable ", router: new ProviderRouter({ fast: [provider] }) });
  await loop.run("question");
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(req.systemPrompt, " stable ");
    assert.deepEqual(req.tools.map(tool => tool.name), ["B", "a", "z"]);
  }
  assert.deepEqual(pipeline.definitions, new ToolPipeline({ tools: tools.reverse() }).definitions);
  const options = { id: "fixture", baseUrl: "https://fixture.invalid", apiKey: "fixture", model: "fixture" };
  const openai = new OpenAICompatProvider({ ...options, fetch: async (_, init) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.messages[0], { role: "system", content: " stable " });
    assert.equal(body.messages[1].role, "user");
    return sse("[DONE]");
  } });
  await new ProviderRouter({ fast: [openai] }).complete("fast", requests[1]);
  for (const promptCache of [undefined, false]) {
    const anthropic = new AnthropicProvider({ ...options, promptCache, fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const marker = promptCache === false ? undefined : { type: "ephemeral" };
      assert.equal(body.system[0].text, " stable ");
      assert.deepEqual(body.system[0].cache_control, marker);
      assert.deepEqual(body.tools.map((tool: Record<string, unknown>) => tool.cache_control), [undefined, undefined, marker]);
      assert.equal(body.messages[0].content[0].cache_control, undefined);
      assert.equal(body.messages.at(-1).content.at(-1).type, "tool_result");
      assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, marker);
      return sse({ type: "message_stop" });
    } });
    await new ProviderRouter({ fast: [anthropic] }).complete("fast", requests[1]);
  }
});
function sse(...frames: unknown[]): Response {
  const encoder = new TextEncoder();
  const serialized = ": heartbeat\r\n\r\n" + frames.map(frame =>
    "data: " + (frame === "[DONE]" ? frame : JSON.stringify(frame)) + "\r\n\r\n").join("");
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of encoder.encode(serialized)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }));
}

test("strong routing falls back from 429, 5xx, network and timeout without settling partial output", async () => {
  const attempts: string[] = [];
  const text: StreamChunk = { type: "text", text: "partial" };
  const fast = new MockProvider("fast", [{ chunks: [{ type: "text", text: "fast route" }] }]);
  const primary = new MockProvider("strong", [{ chunks: [text], error: new ProviderError("rate limited", 429) }]);
  const server = new MockProvider("server", [{ error: new ProviderError("busy", 503) }]);
  const network = new MockProvider("network", [{ error: new ProviderError("connection failed", undefined, true) }]);
  const timeout = new MockProvider("timeout", [{ delayMs: 500, chunks: [text] }]);
  const healthy = new MockProvider("healthy", [{ chunks: [{ type: "text", text: "final" }] }]);
  const router = new ProviderRouter({ fast: [fast], strong: [primary, server, network, timeout, healthy], timeoutMs: 30 });
  assert.equal((await router.complete("fast", request())).text, "fast route");
  const result = await router.complete("strong", request(), { onError(attempt) {
    attempts.push(attempt.provider);
  } });
  assert.equal(result.text, "final");
  assert.deepEqual(attempts, ["strong", "server", "network", "timeout"]);
  assert.deepEqual(result.fallbacks.map(record => record.reason), ["rate_limit", "server_error", "network", "timeout"]);
  assert.equal(result.provider, "healthy");
});

test("nonretryable HTTP errors and request-error hooks stop fallback", async () => {
  const unused = new MockProvider("unused", () => assert.fail("Fallback should not run"));
  for (const status of [401, 429]) {
    const primary = new MockProvider("primary", [{ error: new ProviderError("request failed", status) }]);
    const router = new ProviderRouter({ fast: [primary, unused] });
    await assert.rejects(router.complete("fast", request(), {
      onError(attempt) {
        assert.equal(attempt.fallback?.to, status === 429 ? "unused" : undefined);
        return status === 429;
      },
    }), { message: "request failed" });
  }
});

test("router timeout settles even when the provider has no cooperative cancellation", async () => {
  const primary = new MockProvider("slow", async () => {
    await setTimeout(75);
    return { chunks: [] };
  });
  const backup = new MockProvider("backup", [{ chunks: [{ type: "text", text: "ok" }] }]);
  const result = await new ProviderRouter({ fast: [primary, backup], timeoutMs: 10 }).complete("fast", request());
  assert.equal(result.fallbacks[0].reason, "timeout");
  assert.equal(result.provider, "backup");
});

test("OpenAI-compatible SSE reconstructs indexed tool deltas, reasoning and both cache usage formats", async () => {
  for (const usage of [{ prompt_cache_hit_tokens: 7 }, { prompt_tokens_details: { cached_tokens: 7 } }]) {
    const provider = new OpenAICompatProvider({
      id: "deepseek", apiKey: "fixture", baseUrl: "https://fixture.invalid/v1/", model: "deepseek-chat", sendReasoning: true,
      fetch: async (url, init) => {
        assert.equal(url, "https://fixture.invalid/v1/chat/completions");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.stream_options.include_usage, true);
        assert.equal(body.messages[1].reasoning_content, "prior thinking");
        assert.equal(Object.hasOwn(body.messages[3], "reasoning_content"), false);
        return sse(
          { choices: [{ delta: { reasoning_content: "think", content: "\u4f60",
            tool_calls: [{ index: 1, id: "b", function: { name: "second", arguments: "{}" } },
              { index: 0, id: "a", function: { name: "first", arguments: '{"x":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, ...usage } },
          "[DONE]",
        );
      },
    });
    const result = await new ProviderRouter({ fast: [provider] }).complete("fast", {
      ...request(), messages: [{ role: "user", text: "question" },
        { role: "assistant", text: "prior", reasoning: "prior thinking", calls: [] },
        { role: "user", text: "follow-up" },
        { role: "assistant", text: "plain reply", calls: [] }],
    });
    assert.equal(result.text, "\u4f60");
    assert.equal(result.reasoning, "think");
    assert.deepEqual(result.calls, [{ id: "a", name: "first", args: { x: 1 } }, { id: "b", name: "second", args: {} }]);
    assert.equal(result.usage.inputTokens, 12);
    assert.equal(result.usage.outputTokens, 5);
    assert.equal(result.usage.cachedInputTokens, 7);
    assert.ok(result.usage.totalMs >= result.usage.ttftMs);
  }
});

test("Anthropic SSE assembles tool JSON and cached input usage", async () => {
  const provider = new AnthropicProvider({
    id: "claude", apiKey: "fixture", baseUrl: "https://fixture.invalid/v1", model: "fixture",
    fetch: async (url, init) => {
      assert.equal(url, "https://fixture.invalid/v1/messages");
      assert.equal(new Headers(init?.headers).get("anthropic-version"), "2023-06-01");
      return sse(
        { type: "message_start", message: { usage: { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 2 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "select", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"id":' } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "4}" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 6 } },
        { type: "message_stop" },
      );
    },
  });
  const response = await new ProviderRouter({ fast: [provider] }).complete("fast", request());
  assert.deepEqual(response.calls, [{ id: "a", name: "select", args: { id: 4 } }]);
  assert.equal(response.usage.cachedInputTokens, 7);
  assert.equal(response.usage.inputTokens, 12);
  assert.equal(response.usage.outputTokens, 6);
});

