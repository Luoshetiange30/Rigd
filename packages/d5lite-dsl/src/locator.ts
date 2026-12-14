import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { deepFreeze, scrubEnv } from "@rigd/smart-loop";

export interface LocatorOptions {
  cliPath?: string;
  docsRoot?: string;
  skillDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  lookupRegistry?: (hive: "HKCU" | "HKLM") => string | undefined;
  lookupPath?: (name: string) => string | undefined;
}

function registry(hive: string) {
  const system = process.env.SystemRoot;
  if (!system) return;
  try {
    const text = execFileSync(join(system, "System32", "reg.exe"),
      ["query", hive + "\\Software\\Dimension5\\Lite\\Sketchup\\Install", "/v", "InstallLocation"],
      { windowsHide: true, encoding: "utf8", timeout: 3000, env: scrubEnv(process.env), stdio: ["ignore", "pipe", "ignore"] });
    return text.match(/InstallLocation\s+REG_SZ\s+([^\r\n]+)/i)?.[1].trim();
  } catch { return; }
}

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

export function tryLocateD5LiteCli(options: LocatorOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const lookup = options.lookupRegistry ?? registry;
  function* candidates() {
    yield options.cliPath;
    yield env.D5_LITE_WORKFLOW_CLI;
    if (platform === "win32") {
      for (const hive of ["HKCU", "HKLM"] as const) {
        const dir = lookup(hive);
        if (dir) yield join(dir, "D5LiteWorkflowCli.exe");
      }
    }
    if (platform === "darwin") yield "/Applications/D5 Lite.app/Contents/MacOS/D5LiteWorkflowCli";
    for (const name of ["D5LiteWorkflowCli", "d5lite-workflow-cli"]) {
      if (options.lookupPath) yield options.lookupPath(name);
      else for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
        if (isAbsolute(dir)) yield join(dir, name + (platform === "win32" ? ".exe" : ""));
      }
    }
  }
  const directory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory();
  for (const path of candidates()) {
    if (!path || /[\0\r\n]/.test(path) || !executable(path)) continue;
    const cliPath = resolve(path);
    const root = dirname(cliPath);
    const sibling = join(root, "docs", "DSL");
    const docs = options.docsRoot ?? env.D5_LITE_DOCS_ROOT ?? (directory(sibling) ? sibling : undefined);
    const docsRoot = docs && resolve(docs);
    const home = env.USERPROFILE ?? env.HOME;
    const skillRoots = [
      ...(docsRoot ? [join(docsRoot, "common", "skills"), join(docsRoot, "skills")] : []),
      ...(home ? [join(home, ".agents", "skills")] : []),
      ...(docsRoot ? [join(docsRoot, ".agents", "skills"), docsRoot] : []),
      ...[root, join(root, "docs")].flatMap(dir => [join(dir, "skills"), join(dir, ".agents", "skills"), dir]),
    ];
    const skillDir = options.skillDir ?? skillRoots.map(dir => join(dir, "d5lite-ops-author")).find(directory);
    return deepFreeze({ cliPath, ...(docsRoot && { docsRoot }), ...(skillDir && { skillDir }) });
  }
}

export function locateD5LiteCli(options?: LocatorOptions) {
  const found = tryLocateD5LiteCli(options);
  if (!found) throw new Error("D5LiteWorkflowCli not found. Set D5_LITE_WORKFLOW_CLI to its executable or add it to PATH.");
  return found;
}
