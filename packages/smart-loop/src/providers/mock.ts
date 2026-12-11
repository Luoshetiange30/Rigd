import { setTimeout } from "node:timers/promises";
import type { ProviderAdapter, ProviderRequest, StreamChunk } from "./types.js";

export type MockStep = { chunks?: readonly StreamChunk[]; delayMs?: number; error?: Error };
export class MockProvider implements ProviderAdapter {
  private index = 0;

  constructor(readonly id: string, private readonly script: readonly MockStep[] |
    ((request: ProviderRequest, index: number) => MockStep | Promise<MockStep>)) {}

  async *stream(request: ProviderRequest): AsyncGenerator<StreamChunk> {
    const index = this.index++;
    const step = typeof this.script === "function" ? await this.script(request, index) : this.script[index];
    if (!step) throw new Error("Mock script exhausted at request " + index);
    for (const chunk of step.chunks ?? []) {
      if (step.delayMs) await setTimeout(step.delayMs, undefined, { signal: request.signal });
      request.signal.throwIfAborted();
      yield structuredClone(chunk);
    }
    if (step.error) throw step.error;
  }
}

