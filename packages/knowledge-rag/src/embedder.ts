import { positive, sha256 } from "./chunker.js";

export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

export function terms(text: string): string[] {
  const tokens: string[] = [];
  for (const [word] of text.matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) tokens.push(word);
      for (let i = 1; i < chars.length; i++) tokens.push(chars[i - 1] + chars[i]);
    } else {
      const split = word.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z])([A-Z])/g, "$1 $2");
      tokens.push(word.toLowerCase());
      if (split !== word) tokens.push(...split.toLowerCase().split(" "));
    }
  }
  return tokens;
}

const domain = /^(?:rag|bm25|rrf|sqlite|dsh|dsl|vlm|mcp|plugin|sandbox|embedding|检索|向量|索引|路由|工具|插件|模型|沙箱|引用)$/;

export class LocalDeterministicEmbedder implements EmbeddingProvider {
  readonly name = "local-subwords-v1";
  constructor(readonly dimensions = 512) { positive(dimensions, "dimensions"); }

  async embed(texts: readonly string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    return texts.map(text => {
      const vector = new Float32Array(this.dimensions);
      function add(key: string, weight: number) {
        let hash = 2166136261;
        for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
        vector[(hash >>> 0) % vector.length] += hash < 0 ? -weight : weight;
      }
      for (const word of new Set(terms(text))) {
        add(word, domain.test(word) ? 2 : 1);
        for (let i = 2; i < word.length; i++) add(":" + word.slice(i - 2, i + 1), 0.25);
      }
      const norm = Math.sqrt(vector.reduce((s, x) => s + x * x, 0));
      if (!norm) vector[0] = 1;
      else for (let i = 0; i < vector.length; i++) vector[i] /= norm;
      return vector;
    });
  }
}

export function validateVectors(rows: Float32Array[], count: number, dimensions: number) {
  if (rows.length !== count) throw new Error("Invalid embedding count");
  for (const row of rows) {
    if (!(row instanceof Float32Array) || row.length !== dimensions || !row.every(Number.isFinite)) {
      throw new Error("Invalid embedding vector");
    }
  }
  return rows;
}

interface OpenAiOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  revision?: string;
  dimensions?: number;
  timeoutMs?: number;
  batchSize?: number;
}

export class OpenAiCompatibleEmbedder implements EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  private readonly url: string;
  private readonly batchSize: number;
  private readonly timeout: number;
  constructor(private readonly options: OpenAiOptions) {
    this.options = { ...options };
    const endpoint = new URL(options.baseUrl);
    const base = endpoint.pathname.replace(/\/+$/, "");
    endpoint.pathname = base + (base.endsWith("/v1") ? "" : "/v1") + "/embeddings";
    this.url = endpoint.href;
    // Keep deployment paths, credentials and query parameters out of persisted metadata.
    this.name = "openai:" + sha256(JSON.stringify([endpoint.origin, endpoint.pathname, options.model, options.revision]));
    this.dimensions = positive(options.dimensions ?? 1536, "dimensions");
    this.batchSize = positive(options.batchSize ?? 64, "batchSize");
    this.timeout = positive(options.timeoutMs ?? 30000, "timeoutMs");
  }

  async embed(texts: readonly string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { apiKey, model, dimensions } = this.options;
    const result: Float32Array[] = [];
    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      const input = texts.slice(offset, offset + this.batchSize);
      const timer = AbortSignal.timeout(this.timeout);
      const abort = signal ? AbortSignal.any([timer, signal]) : timer;
      const response = await fetch(this.url, {
        method: "POST", signal: abort, redirect: "error",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model, input, dimensions })
      });
      if (!response.ok) throw new Error("Embedding HTTP " + response.status);
      const body = await response.json() as { data?: unknown };
      abort.throwIfAborted();
      if (!Array.isArray(body?.data) || body.data.length !== input.length) throw new Error("Invalid embedding count");
      const batch: Float32Array[] = new Array(input.length);
      for (const item of body.data) {
        const { index, embedding } = item ?? {};
        if (!Number.isInteger(index) || index < 0 || index >= input.length || batch[index] ||
            !Array.isArray(embedding) || !embedding.every(Number.isFinite)) throw new Error("Invalid embedding response");
        batch[index] = Float32Array.from(embedding);
      }
      result.push(...validateVectors(batch, input.length, this.dimensions));
    }
    return result;
  }
}
