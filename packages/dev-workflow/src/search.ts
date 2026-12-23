import { emptyCheckpoint, type BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { citation, createKnowledgeRagPlugin, estimate, type HybridRetriever, type KnowledgeStore, type SearchHit } from "@rigd/knowledge-rag";
import { fenceUntrustedContext, scanCitedContext, scanCitedExcerpt, scanSourceBoundary, scanForPromptInjection, type InjectionMatch } from "./security.js";
import type { DevWorkflowState } from "./types.js";

export const searchWarning = "Security warning: injection detected during development search";

// A failed node cannot commit its return value. Append findings independently
// before releasing a result, without mutating the graph's pending writes.
export function searchJournal(saver: BaseCheckpointSaver, threadId: string) {
  const config = { configurable: { thread_id: threadId, checkpoint_ns: "dev_search" } };
  return {
    async record(findings: InjectionMatch[]) {
      if (!findings.length) return;
      const checkpoint = emptyCheckpoint();
      checkpoint.channel_values = { findings };
      checkpoint.channel_versions = { findings: 1 };
      await saver.put(config, checkpoint, { source: "update", step: 0, parents: {} }, checkpoint.channel_versions);
    },
    async restore(state: DevWorkflowState): Promise<DevWorkflowState> {
      const findings = [...state.contextFindings];
      let warned = false;
      for await (const { checkpoint } of saver.list(config)) {
        for (const match of checkpoint.channel_values.findings as InjectionMatch[]) {
          warned = true;
          if (!findings.some(m => m.rule === match.rule && m.source === match.source)) findings.push(match);
        }
      }
      if (!warned) return state;
      return { ...state, contextFindings: findings, untrustedInjectionDetected: true,
        scopeDriftReasons: [...new Set([...state.scopeDriftReasons, searchWarning])] };
    }
  };
}

// Reconstruct the two preceding nonblank lines (key and colon may be
// separate). Ranked hits may overlap, be reversed, or omit the key entirely.
function sanitizeHits(hits: SearchHit[], findings: InjectionMatch[], store?: KnowledgeStore) {
  const prefixes = new Map<SearchHit, string>();
  let file: string | undefined;
  const lines = new Map<number, string>();
  const ordered = hits.toSorted((a, b) => a.filePath === b.filePath
    ? a.lineStart - b.lineStart : a.filePath < b.filePath ? -1 : 1);
  for (const hit of ordered) {
    if (file !== hit.filePath) {
      lines.clear();
      file = hit.filePath;
    }
    let before = hit.lineStart;
    const prefix: string[] = [];
    while (prefix.length < 2 && lines.has(before - 1)) {
      const line = lines.get(--before)!;
      if (line.trim()) prefix.unshift(line);
    }
    if (before > 1 && prefix.length < 2) {
      prefix.unshift(...store?.precedingLines?.(file, before, 2 - prefix.length) ?? []);
    }
    if (prefix.length) prefixes.set(hit, prefix.join("\n") + "\n");
    const sourceLines = hit.content.split("\n");
    // A clipped final line can omit a key. Leave it out so the next hit
    // gets the complete preceding line from the index for scanning.
    if (hit.truncated) sourceLines.pop();
    sourceLines.forEach((line, i) => lines.set(hit.lineStart + i, line));
  }
  return hits.map(hit => sanitize(hit, findings, prefixes.get(hit)));
}

function sanitize(hit: SearchHit, findings: InjectionMatch[], prefix?: string) {
  const safe = { ...hit };
  if (prefix) {
    const boundary = scanSourceBoundary(prefix, hit.content);
    findings.push(...boundary.matches);
    safe.content = boundary.content;
  }
  // Headings, symbols and filenames also appear in the structured tool value.
  for (const [key, value] of Object.entries(safe)) {
    if (typeof value !== "string") continue;
    const scan = scanForPromptInjection(value, "untrusted_context");
    findings.push(...scan.matches);
    Object.assign(safe, { [key]: scan.sanitizedText });
  }
  safe.citation = citation(safe);
  const header = safe.citation + "\n";
  const combined = scanCitedExcerpt(header, safe.content);
  findings.push(...combined.matches);
  safe.content = combined.sanitizedText.slice(header.length);
  return { hit: safe, lineCountChanged: hit.content.split("\n").length !== safe.content.split("\n").length };
}

export function guardedContext(hits: SearchHit[], store?: KnowledgeStore) {
  const contextFindings: InjectionMatch[] = [];
  const safe = sanitizeHits(hits, contextFindings, store).map(item => item.hit);
  const scan = scanCitedContext(safe);
  contextFindings.push(...scan.matches);
  return { retrievedContext: fenceUntrustedContext(scan.sanitizedText, scan), citations: safe.map(hit => hit.citation),
    untrustedInjectionDetected: contextFindings.length > 0, contextFindings };
}

function fence(hit: SearchHit, body: string, findings: InjectionMatch[]) {
  const header = hit.citation + "\n";
  const scan = scanCitedExcerpt(header, body);
  findings.push(...scan.matches);
  return fenceUntrustedContext(header + body, scan);
}

function fit(hits: ReturnType<typeof sanitize>[], budget: number, findings: InjectionMatch[]) {
  const result: SearchHit[] = [];
  for (const { hit, lineCountChanged } of hits) {
    const prefix = result.length ? "\n\n" : "";
    let content = fence(hit, hit.content, findings);
    if (estimate(prefix + content) > budget) {
      // As in HybridRetriever, truncate only the first result. Reserve the
      // complete fence and citation first and never split a UTF-8 character.
      if (result.length) break;
      let bytes = budget * 4 - Buffer.byteLength(fence(hit, "", findings));
      let end = 0;
      for (const char of hit.content) {
        bytes -= Buffer.byteLength(char);
        if (bytes < 0) break;
        end += char.length;
      }
      const body = hit.content.slice(0, end).trimEnd();
      if (!body) break;
      hit.truncated = true;
      // A redaction can collapse several original lines. Keep the retriever's
      // range in that case rather than attributing content to too few lines.
      if (!lineCountChanged) hit.lineEnd = Math.min(hit.lineEnd, hit.lineStart + body.split("\n").length - 1);
      hit.citation = citation(hit);
      content = fence(hit, body, findings);
    }
    const tokenEstimate = estimate(prefix + content);
    if (tokenEstimate > budget) break;
    result.push({ ...hit, content, tokenEstimate });
    budget -= tokenEstimate;
  }
  return result;
}

export function guardedKnowledgePlugin(retriever: HybridRetriever, journal: ReturnType<typeof searchJournal>) {
  return createKnowledgeRagPlugin({
    retriever: {
      store: retriever.store,
      async search(query, options) {
        const hits = await retriever.search(query, options);
        const findings: InjectionMatch[] = [];
        const safe = sanitizeHits(hits, findings, retriever.store);
        const result = fit(safe, options?.maxContextTokens ?? 2000, findings);
        // A directive may emerge only when citation and body are rendered together.
        await journal.record(findings);
        return result;
      }
    },
    // The fenced content already contains its citation. Keep the citation
    // field separately for provenance validation and structured consumers.
    render: hits => hits.map(hit => hit.content).join("\n\n")
  });
}
