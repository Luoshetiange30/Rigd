import { createHash } from "node:crypto";
import { extname } from "node:path";

export interface ChunkOptions { maxChunkChars?: number; overlapLines?: number }
export interface Chunk {
  chunkId: string;
  filePath: string;
  language: string;
  symbol: string | null;
  headingPath: string | null;
  lineStart: number;
  lineEnd: number;
  content: string;
  contentHash: string;
  tokenEstimate: number;
}

export const supported = /\.(?:mdx?|tsx?|[mc]?js|cpp|cc|hpp|h|rb|py)$/i;
export const sha256 = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
export const estimate = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
export function positive(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(label);
  return value;
}

function declaration(line: string, lang: string) {
  if (lang === "rb" || lang === "py") {
    return /^(?:async\s+)?(?:def|class|module)\s+(?:self\.)?(\w+(?:::\w+)*[!?=]?)/.exec(line)?.[1];
  }
  const body = line.replace(/^(?:(?:export|default|declare|abstract|async|public|private|protected|static|readonly|override|get|set|inline|virtual|constexpr)\s+)+/, "");
  const named = /^(?:(?:class|struct|interface|enum|namespace|type|const|let|var)\s+|function\b\s*\*?\s*)([\w$]+)/.exec(body);
  if (named) return named[1];
  if (/^(?:if|switch|for|while|catch|return|throw|new|else|await|do)\b/.test(body)) return;
  const signature = /^((?:[\w:<>*,&]+\s+)*)[*&~]?([\w$:]+)(?:<[^()]+>)?\s*\((.*)$/.exec(body);
  if (signature) {
    const [, returnType, qualified, tail] = signature;
    const prototype = returnType && /\)\s*(?:const\s*)?(?:override\s*)?;/.test(tail);
    if (prototype || !tail || /^[^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:[:{]|$)/.test(tail)) {
      return qualified.split("::").pop();
    }
  }
  return /^export\s+(?:default\s+)?([\w$]+|\{.*\})/.exec(line)?.[1];
}

export function chunkOptions({ maxChunkChars = 1800, overlapLines = 4 }: ChunkOptions) {
  positive(maxChunkChars, "maxChunkChars");
  if (!Number.isSafeInteger(overlapLines) || overlapLines < 0) throw new RangeError("overlapLines");
  return { maxChunkChars, overlapLines };
}

export function chunkFile(filePath: string, text: string, options: ChunkOptions = {}): Chunk[] {
  const { maxChunkChars: max, overlapLines: overlap } = chunkOptions(options);
  const language = extname(filePath).slice(1).toLowerCase();
  const lines = text.split(/\r\n?|\n/);
  const chunks: Chunk[] = [];
  let start = 0, symbol: string | null = null, headingPath: string | null = null;
  function flush(end: number) {
    while (end > start && !lines[end - 1].trim()) end--;
    while (start < end && !lines[start].trim()) start++;
    while (start < end) {
      let stop = start + 1, size = lines[start].length;
      while (stop < end && size + 1 + lines[stop].length <= max) size += 1 + lines[stop++].length;
      const content = lines.slice(start, stop).join("\n");
      const contentHash = sha256(content);
      if (content.trim()) chunks.push({ filePath, language, symbol, headingPath, content, contentHash,
        chunkId: sha256(JSON.stringify([filePath, start, stop, contentHash])),
        lineStart: start + 1, lineEnd: stop, tokenEstimate: estimate(content) });
      if (stop === end) break;
      // Reduce overlap when a window cannot fit even one new line.
      let next = stop, length = lines[stop].length;
      while (next > start + 1 && stop - next < overlap && length + lines[next - 1].length + 1 <= max) {
        length += lines[--next].length + 1;
      }
      start = next;
    }
  }

  const headings: string[] = [];
  let fence = "", block = false, comment = -1;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (language === "md" || language === "mdx") {
      const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(raw);
      if (fence) {
        if (marker?.[1].startsWith(fence) && /^[ \t]*$/.test(marker[2])) fence = "";
        continue;
      }
      if (marker && (marker[1][0] === "~" || !marker[2].includes("\x60"))) {
        fence = marker[1];
        continue;
      }
      const heading = /^ {0,3}(#{1,4})\s+(.+)/.exec(raw.trimEnd());
      if (!heading) continue;
      flush(i);
      start = i;
      headings.length = heading[1].length - 1;
      headings.push(heading[2].replace(/\s+#+$/, ""));
      headingPath = headings.filter(Boolean).join(" > ");
    } else {
      if (block || /^(?:\/\/|\/\*|#|@)/.test(line)) {
        if (comment < 0) comment = i;
        block = (block || line.startsWith("/*")) && !line.includes("*/");
        continue;
      }
      const name = declaration(line, language);
      if (name && (!/^\s/.test(raw) || !/^(?:const|let|var)\b/.test(line))) {
        const boundary = comment < 0 ? i : comment;
        flush(boundary);
        start = boundary;
        symbol = name;
      }
      comment = -1;
    }
  }
  flush(lines.length);
  return chunks;
}
