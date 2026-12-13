import { endpoint, streamSse, type HttpProviderOptions } from "./sse.js";
import { ProviderError, type ProviderAdapter, type ProviderRequest, type StreamChunk } from "./types.js";

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}
interface MessageEvent {
  type: string;
  index: number;
  error?: { type?: string; message?: string };
  message?: { usage?: AnthropicUsage };
  usage?: AnthropicUsage;
  content_block?: { type: string; id?: string; name?: string; input?: unknown; text?: string };
  delta?: { type: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string };
}

export class AnthropicProvider implements ProviderAdapter {
  constructor(private readonly options: HttpProviderOptions & { maxTokens?: number; promptCache?: boolean }) {}
  get id(): string { return this.options.id; }

  async *stream(request: ProviderRequest): AsyncGenerator<StreamChunk> {
    const { fetch: fetcher = fetch, apiKey, baseUrl, model, maxTokens = 4096 } = this.options;
    const messages: { role: "user" | "assistant"; content: object[] }[] = [];
    for (const message of request.messages) {
      const role = message.role === "assistant" ? "assistant" : "user";
      const last = messages.at(-1);
      const content = last?.role === role ? last.content : [];
      if (content !== last?.content) messages.push({ role, content });
      if (message.role === "tool") {
        content.push({ type: "tool_result", tool_use_id: message.result.call.id,
          is_error: !message.result.ok, content: message.result.content });
      } else {
        if (message.text) content.push({ type: "text", text: message.text });
        if (message.role === "assistant") {
          for (const call of message.calls) content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
          if (!message.text && !message.calls.length) content.push({ type: "text", text: " " });
        }
      }
    }
    const cache = this.options.promptCache === false ? {} : { cache_control: { type: "ephemeral" } };
    const lastBlock = messages.at(-1)?.content.at(-1);
    if (lastBlock) Object.assign(lastBlock, cache);
    const tools = request.tools.map(({ parameters, ...tool }, index) => ({
      ...tool, input_schema: parameters, ...(index === request.tools.length - 1 && cache),
    }));
    const body = { model, max_tokens: maxTokens, messages, stream: true,
      ...(request.systemPrompt !== undefined && { system: [{ type: "text", text: request.systemPrompt, ...cache }] }),
      ...(tools.length && { tools }) };
    const calls = new Map<number, { id: string; name: string; input: unknown; json: string }>();
    let done = false;
    let stopReason: string | undefined;
    for await (const data of streamSse(fetcher, endpoint(baseUrl, "/v1/messages"),
      { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, body, request.signal)) {
      const event: MessageEvent = JSON.parse(data);
      if (event.type === "error") {
        const status = event.error?.type === "overloaded_error" ? 529
          : event.error?.type === "rate_limit_error" ? 429
          : event.error?.type === "api_error" ? 500 : undefined;
        throw new ProviderError(event.error?.message ?? "Anthropic stream error", status);
      }
      const usage = event.message?.usage ?? event.usage;
      if (usage) yield { type: "usage", usage: {
        ...(usage.input_tokens !== undefined && { inputTokens: usage.input_tokens
          + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) }),
        ...(usage.output_tokens !== undefined && { outputTokens: usage.output_tokens }),
        ...(usage.cache_read_input_tokens !== undefined && { cachedInputTokens: usage.cache_read_input_tokens }),
      } };
      const block = event.content_block;
      if (block?.type === "tool_use" && block.id && block.name) {
        calls.set(event.index, { id: block.id, name: block.name, input: block.input ?? {}, json: "" });
        yield { type: "tool-delta", index: event.index };
      }
      const delta = event.delta;
      const text = block?.text ?? delta?.text;
      if (text) yield { type: "text", text };
      if (delta?.thinking) yield { type: "reasoning", text: delta.thinking };
      const call = calls.get(event.index);
      if (delta?.type === "input_json_delta" && call) {
        call.json += delta.partial_json ?? "";
        yield { type: "tool-delta", index: event.index };
      }
      stopReason = delta?.stop_reason ?? stopReason;
      if (event.type === "message_stop") { done = true; break; }
    }
    if (!done) throw new ProviderError("Anthropic stream ended before message_stop", undefined, true);
    if (calls.size && stopReason && stopReason !== "tool_use") {
      throw new ProviderError("Anthropic stopped before completing tool calls: " + stopReason);
    }
    for (const [, { id, name, input, json }] of [...calls].sort(([a], [b]) => a - b)) {
      yield { type: "tool-call", call: { id, name, args: json ? JSON.parse(json) : input } };
    }
  }
}

