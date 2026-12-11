import { ProviderError } from "./types.js";

export interface HttpProviderOptions {
  id: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  fetch?: typeof globalThis.fetch;
}
export function endpoint(baseUrl: string, suffix: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return (base.endsWith("/v1") && suffix.startsWith("/v1/") ? base.slice(0, -3) : base) + suffix;
}

export async function* streamSse(
  fetcher: typeof fetch, url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal,
): AsyncGenerator<string> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
      body: JSON.stringify(body), signal,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new ProviderError("Provider connection failed", undefined, true, { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError("Provider returned HTTP " + response.status, response.status);
  }
  if (!response.body) throw new ProviderError("Provider response has no stream", undefined, true);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        signal.throwIfAborted();
        throw new ProviderError("Provider stream disconnected", undefined, true, { cause: error });
      });
      buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += "\n\n";
      // Hold a trailing CR so CRLF can span two transport chunks.
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (line === "" && data.length) {
          yield data.join("\n");
          data = [];
        }
      }
      if (done) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

