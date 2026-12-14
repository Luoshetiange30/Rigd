import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { checkedPath, checkSecrets, pinDirectory, validatePath, verifyDirectory, type DirectoryPin } from "./paths.js";
import type { RigdPlugin } from "./plugin.js";
import { deepFreeze, type ToolDefinition } from "./types.js";

export interface SkillMetadata {
  name: string;
  description: string;
  directory: string;
  skillFile: string;
}

async function read(pin: DirectoryPin, path: string, signal?: AbortSignal) {
  const directory = pin.path;
  verifyDirectory(pin);
  const file = await checkedPath(directory, path);
  checkSecrets(relative(directory, file));
  verifyDirectory(pin);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await handle.stat({ bigint: true });
    if (actual.nlink > 1n) throw new Error("Hard-linked skill file denied");
    const expected = await lstat(await checkedPath(directory, path), { bigint: true });
    verifyDirectory(pin);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new Error("Invalid or changed skill file");
    }
    return await handle.readFile({ encoding: "utf8", signal });
  } finally {
    await handle.close();
  }
}

function metadata(text: string) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
  if (!/^---[ \t]*$/.test(lines[0]) || end < 1) throw new Error("Missing skill frontmatter");
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    const match = /^(name|description):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    if (fields.has(key)) throw new Error("Duplicate skill field: " + key);
    let value = raw.trim();
    if (/^['"]/.test(value)) {
      if (value.length < 2 || value.at(-1) !== value[0]) throw new Error("Invalid skill quoting");
      value = value.slice(1, -1).trim();
    }
    fields.set(key, value);
  }
  const name = fields.get("name");
  const description = fields.get("description");
  if (!name || !/^[a-z0-9][a-z0-9_-]*$/i.test(name) || !description) throw new Error("Invalid skill metadata");
  return { name, description };
}

interface SkillArgs { name: string; reference?: string }
interface SkillResult extends SkillArgs { path: string; content: string }

export class SkillLoader {
  private readonly roots: string[];
  private skills = new Map<string, SkillMetadata>();
  private readonly pins = new WeakMap<SkillMetadata, DirectoryPin>();

  constructor(directories: string | readonly string[]) {
    this.roots = (typeof directories === "string" ? [directories] : directories).map(dir => resolve(dir));
    if (!this.roots.length) throw new Error("Missing skill roots");
  }

  async discover(): Promise<readonly SkillMetadata[]> {
    const next = new Map<string, SkillMetadata>();
    for (const root of this.roots) {
      const base = await realpath(root);
      for (const entry of await readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const directory = await checkedPath(base, join(base, entry.name));
        const skillFile = join(directory, "SKILL.md");
        const info = await lstat(skillFile).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!info) continue;
        const pin = pinDirectory(directory);
        if (pin.path !== directory) throw new Error("Skill directory changed");
        const fields = metadata(await read(pin, skillFile));
        if (next.has(fields.name)) throw new Error("Duplicate skill: " + fields.name);
        const skill = deepFreeze({ ...fields, directory, skillFile });
        next.set(fields.name, skill);
        this.pins.set(skill, pin);
      }
    }
    this.skills = next;
    return this.list();
  }

  list(): readonly SkillMetadata[] {
    return Object.freeze([...this.skills.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  formatIndexPrompt(): string {
    return ["Call load_skill with a name and optional reference to read instructions.",
      ...this.list().map(skill => "- " + skill.name + ": " + skill.description)].join("\n");
  }

  resolvePath(name: string, reference?: string): string {
    const skill = this.skills.get(name);
    if (!skill) throw new Error("Unknown skill: " + name);
    if (reference === undefined) return skill.skillFile;
    validatePath(reference, true);
    checkSecrets(reference);
    const path = resolve(skill.directory, reference);
    checkSecrets(relative(skill.directory, path));
    return path;
  }

  async load(name: string, reference?: string, signal?: AbortSignal): Promise<SkillResult> {
    const path = this.resolvePath(name, reference);
    const content = await read(this.pins.get(this.skills.get(name)!)!, path, signal);
    return deepFreeze({ name, path, ...(reference !== undefined && { reference }), content });
  }
}

export function createLoadSkillTool(loader: SkillLoader): ToolDefinition<SkillArgs, SkillResult> {
  return {
    name: "load_skill", description: "Read a skill or its relative reference file.", executionMode: "readonly",
    parameters: { type: "object", required: ["name"], additionalProperties: false,
      properties: { name: { type: "string" }, reference: { type: "string" } } },
    execute: ({ name, reference }, { signal }) => loader.load(name, reference, signal),
    resolveReadPath: ({ name, reference }) => loader.resolvePath(name, reference),
    output: {
      validate(value) {
        const result = value as SkillResult;
        if (!result || typeof result.name !== "string" || !result.name || typeof result.path !== "string"
          || !result.path || typeof result.content !== "string"
          || (result.reference !== undefined && typeof result.reference !== "string")) throw new TypeError("Invalid skill result");
        return result;
      },
      render: (_, result) => [{ type: "text", text: result.content }],
    },
  };
}

export function createSkillsPlugin(directories: string | readonly string[]): RigdPlugin {
  return { name: "skills", async setup(ctx) {
    const loader = new SkillLoader(directories);
    await loader.discover();
    ctx.addSystemPromptSection("skills-index", loader.formatIndexPrompt());
    ctx.registerTool(createLoadSkillTool(loader));
  } };
}
