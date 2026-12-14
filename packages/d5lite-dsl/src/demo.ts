import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockProvider, PluginHost, ProviderRouter, SmartAgentLoop, type MockStep } from "@rigd/smart-loop";
import { createD5LitePlugin, createVlmSelfCheckPlugin, D5LiteCliClient, encodeRgbPng, tryLocateD5LiteCli,
  type D5CliRunner } from "./index.js";
import { object } from "./internal.js";

async function doctor() {
  const located = tryLocateD5LiteCli();
  if (!located) {
    console.log("D5LiteWorkflowCli not found. Set D5_LITE_WORKFLOW_CLI to enable the live probe.");
    return;
  }
  const client = new D5LiteCliClient({ ...located, workDir: tmpdir() });
  for (const [command, probe] of [
    ["doctor", () => client.doctor()],
    ["help", () => client.help()],
    ["help search", () => client.help({ search: "color", limit: 3 })],
  ] as const) {
    const { ok, exitCode, payload } = await probe();
    if (!ok) process.exitCode = 1;
    const { adapters, contractSet } = payload;
    const summarySet = object(contractSet) ? { apiVersion: contractSet.apiVersion,
      digest: contractSet.digest, fileCount: contractSet.fileCount } : null;
    const summary = Array.isArray(adapters) ? adapters.map(a => object(a) ?
      { id: a.id, name: a.name, status: a.status, available: a.available } : a) : object(adapters) ? Object.keys(adapters) : [];
    console.log(JSON.stringify({ command, ok, exitCode, ...(command === "doctor" && { adapters: summary }), contractSet: summarySet }));
  }
}

async function workflow(workDir: string) {
  const host = new PluginHost();
  let exposure = -1;
  const runner: D5CliRunner = async (_, args) => {
    const respond = (data: object, exitCode = 0) => ({ stdout: JSON.stringify(data), stderr: "", truncated: false, exitCode });
    if (args[0] === "help") return respond({ parameter: "exposure" });
    const file = await readFile(args[args.indexOf("--file") + 1]);
    const scene = JSON.parse(file.toString());
    if (args[1] === "validate") return "exposure" in scene ? respond({ diagnostics: [] })
      : respond({ diagnostics: [{ severity: "error", message: "Replace brightness with exposure" }] }, 2);
    const planDigest = "sha256:" + createHash("sha256").update(file).digest("hex");
    if (args[1] === "plan") return respond({ risk: "write", planDigest });
    assert.equal(args[1], "execute");
    assert.equal(args[args.indexOf("--approve-plan") + 1], planDigest);
    exposure = scene.exposure;
    await writeFile(args[args.indexOf("--receipt") + 1], JSON.stringify({ planDigest }));
    return respond({ ok: true });
  };
  const client = new D5LiteCliClient({ cliPath: "mock", workDir, runner });
  let approved = false;
  let approvals = 0;
  try {
    await host.use(createD5LitePlugin({ client, workDir }));
    await host.use(createVlmSelfCheckPlugin({ goal: "Balanced interior",
      async capturePreview({ round }) {
        const path = join(workDir, round + ".png");
        await writeFile(path, encodeRgbPng(2, 1, exposure > 1 ? Buffer.alloc(6, 255) : Buffer.from([64, 64, 64, 192, 192, 192])));
        return path;
      },
      async evaluator({ round, stats }) {
        const pass = stats.blownHighlightPct === 0;
        console.log(JSON.stringify({ round, stats, pass }));
        return { lighting: 5, composition: 4, moodMatch: 4, exposure: pass ? 5 : 1, overallPass: pass,
          patchHints: pass ? [] : ["Set exposure to 1"] };
      },
      onApprovedVisual({ round }) { assert.equal(round, 1); approved = true; },
    }));
    let scene: Record<string, number> = { brightness: 3 };
    const provider = new MockProvider("offline", ({ messages }, index) => {
      const call = (name: string, args: object): MockStep => ({
        chunks: [{ type: "tool-call", call: { id: "c" + index, name: "d5_" + name, args } }],
      });
      const last = messages.at(-1)!;
      if (!index) return call("help", { operation: "lite.exposure" });
      if (last.role === "user") {
        assert.match(last.text, /Set exposure to 1/);
        scene = { exposure: 1 };
        return call("workflow_validate", { workflow: scene });
      }
      assert(last.role === "tool" && last.result.ok && object(last.result.value));
      const { call: tool, value } = last.result;
      console.log(JSON.stringify({ tool: tool.name, ok: value.ok, diagnostics: value.diagnostics }));
      switch (tool.name) {
        case "d5_help": return call("workflow_validate", { workflow: scene });
        case "d5_workflow_validate":
          if (value.ok) return call("workflow_plan", { workflow: scene });
          assert.match(JSON.stringify(value.diagnostics), /Replace brightness with exposure/);
          scene = { exposure: 3 };
          return call("workflow_validate", { workflow: scene });
        case "d5_workflow_plan": return call("workflow_execute", { planDigest: value.planDigest });
        default:
          assert(value.ok);
          return { chunks: [{ type: "text", text: "Preview ready." }] };
      }
    });
    const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [provider] }), maxSteps: 14,
      systemPrompt: host.buildSystemPrompt(), pipeline: host.createPipeline({ approve(_, reason) {
        console.log("Mock approval: " + reason);
        approvals++;
        return true;
      } }) });
    const [summary] = await loop.run("Balance the preview.");
    assert.equal(summary.stopReason, "completed");
    assert.equal(approvals, 2);
    assert(approved);
    console.log("Workflow completed with visual approval.");
  } finally { await host.disposeAll(); }
}

if (process.argv.includes("--live-doctor")) await doctor();
else if (process.argv.includes("workflow")) {
  const dir = await mkdtemp(join(tmpdir(), "rigd-demo-"));
  try { await workflow(dir); } finally { await rm(dir, { recursive: true, force: true }); }
} else throw new Error("Specify --exp workflow or --live-doctor");
