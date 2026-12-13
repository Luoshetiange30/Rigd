import { endpoint, streamSse, type HttpProviderOptions } from "./sse.js";
import { ProviderError, type ProviderAdapter, type ProviderRequest, type StreamChunk } from "./types.js";

interface CompletionChunk {
  error?: { message?: string };
  choices?: { finish_reason?: string | null; delta?: {
    content?: string;
    reasoning_content?: string;
    tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
  } }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

export class OpenAICompatProvider implements ProviderAdapter {
  constructor(private readonly options: HttpProviderOptions & { sendReasoning?: boolean }) {}
  get id(): string { return this.options.id; }

  async *stream(request: ProviderRequest): AsyncGenerator<StreamChunk> {
    const { fetch: fetcher = fetch, baseUrl, apiKey, model, sendReasoning } = this.options;
    const messages = request.messages.map(message => {
      if (message.role === "user") return { role: "user", content: message.text };
      if (message.role === "tool") return {
        role: "tool", tool_call_id: message.result.call.id,
        content: message.result.content.map(block => block.text).join("\n"),
      };
      return {
        role: "assistant", content: message.text || null,
        ...(sendReasoning && message.reasoning !== undefined && { reasoning_content: message.reasoning }),
        ...(message.calls.length && { tool_calls: message.calls.map(call => ({
          id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) },
        })) }),
      };
    });
    if (request.systemPrompt !== undefined) messages.unshift({ role: "system", content: request.systemPrompt });
    const body = { model, messages, stream: true, stream_options: { include_usage: true },
      ...(request.tools.length && { tools: request.tools.map(tool => ({ type: "function", function: tool })) }) };
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let done = false;
    let finishReason: string | null | undefined;
    for await (const data of streamSse(fetcher, endpoint(baseUrl, "/chat/completions"),
      { authorization: "Bearer " + apiKey }, body, request.signal)) {
      if (data === "[DONE]") { done = true; break; }
      const chunk: CompletionChunk = JSON.parse(data);
      if (chunk.error) throw new ProviderError(chunk.error.message ?? "Provider stream error");
      const choice = chunk.choices?.[0];
      finishReason = choice?.finish_reason ?? finishReason;
      const delta = choice?.delta;
      if (delta?.content) yield { type: "text", text: delta.content };
      if (delta?.reasoning_content) yield { type: "reasoning", text: delta.reasoning_content };
      for (const part of delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: "", name: "", args: "" };
        call.id += part.id ?? "";
        call.name += part.function?.name ?? "";
        call.args += part.function?.arguments ?? "";
        calls.set(part.index, call);
        yield { type: "tool-delta", index: part.index };
      }
      if (chunk.usage) yield { type: "usage", usage: {
        inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0,
        cachedInputTokens: chunk.usage.prompt_cache_hit_tokens ?? chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
      } };
    }
    if (!done) throw new ProviderError("Provider stream ended before [DONE]", undefined, true);
    if (calls.size && finishReason && finishReason !== "tool_calls") {
      throw new ProviderError("Provider stopped before completing tool calls: " + finishReason);
    }
    for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
      if (!call.id || !call.name) throw new ProviderError("Provider emitted an incomplete tool call");
      yield { type: "tool-call", call: { id: call.id, name: call.name, args: JSON.parse(call.args) } };
    }
  }
}

