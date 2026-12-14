import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginHost, SandboxPolicy, SkillLoader, createSandboxPlugin, createSkillsPlugin } from "../src/index.js";

test("two-stage loading preserves the static index and rejects reference escapes", async t => {
  const root = await mkdtemp(join(tmpdir(), "skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skill = join(root, "a");
  const sibling = join(root, "ab");
  for (const dir of [skill, sibling]) await mkdir(dir);
  const body = "---\r\nname: 'z'\r\ndescription: \"Short description\"\r\n---\r\nPrivate body";
  await writeFile(join(skill, "SKILL.md"), body);
  await writeFile(join(skill, "note.md"), "details");
  await writeFile(join(sibling, "SKILL.md"), "---\nname: A\ndescription: Review\n---\nOther");
  await symlink(sibling, join(skill, "link"), "junction");
  const loader = new SkillLoader([root]);
  assert.deepEqual((await loader.discover()).map(item => item.name), ["A", "z"]);
  for (const path of ["../ab/SKILL.md", "..\\ab\\SKILL.md", join(sibling, "SKILL.md"), "link/SKILL.md", "Z:\\outside"]) {
    await assert.rejects(loader.load("z", path));
  }
  await assert.rejects(loader.load("missing"));
  const host = new PluginHost();
  await host.use(createSkillsPlugin(root));
  const before = host.buildSystemPrompt();
  assert.match(before, /load_skill.*\n- A: Review\n- z: Short description$/);
  assert.doesNotMatch(before, /Private body|details/);
  const results = await host.createPipeline().run([{ name: "z" }, { name: "z", reference: "note.md" }]
    .map((args, i) => ({ name: "load_skill", args, id: String(i) })), new AbortController().signal);
  assert.deepEqual(results.map(r => r.content[0].text), [body, "details"]);
  assert.equal(before, host.buildSystemPrompt());
  await writeFile(join(sibling, "SKILL.md"), body);
  await assert.rejects(loader.discover(), /Duplicate/);
  for (const bad of [body.replace("'z'", "'../x'"), body.replace("Short description", ""), "missing"]) {
    await writeFile(join(sibling, "SKILL.md"), bad);
    await assert.rejects(loader.discover(), /Invalid|Missing/);
  }
});

test("skill references reject secrets independently and honor the sandbox's resolved path policy", async t => {
  const root = await mkdtemp(join(tmpdir(), "skills-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, "example");
  await mkdir(directory);
  await writeFile(join(directory, "SKILL.md"), "---\nname: example\ndescription: review\n---\nbody");
  const loader = new SkillLoader(root);
  await loader.discover();
  const host = new PluginHost();
  await host.use(createSkillsPlugin(root));
  await host.use(createSandboxPlugin(new SandboxPolicy({ workspaceRoot: root,
    deniedPathPatterns: [/example\/blocked\.md$/] })));
  const pipeline = host.createPipeline();
  const signal = new AbortController().signal;
  for (const reference of [".env", ".ENV.local", "private.pem", "client.key", "id_rsa", "secrets.md", "credentials"]) {
    await writeFile(join(directory, reference), "sensitive");
    await assert.rejects(loader.load("example", reference), /sensitive/);
    const [result] = await pipeline.run([{ name: "load_skill", id: "1", args: { name: "example", reference } }], signal);
    assert.ok(!result.ok && result.errorCode === "denied");
  }
  await writeFile(join(directory, "blocked.md"), "policy");
  const [blocked, allowed] = await pipeline.run(["blocked.md", "SKILL.md"].map(reference => ({
    name: "load_skill", id: reference, args: { name: "example", reference },
  })), signal);
  assert.ok(!blocked.ok && blocked.errorCode === "denied");
  assert.ok(allowed.ok);
});

test("empty frontmatter ends immediately and discovered directory replacements fail closed", async t => {
  const root = await mkdtemp(join(tmpdir(), "skills-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, "sample");
  const file = join(directory, "SKILL.md");
  await mkdir(directory);
  const loader = new SkillLoader(root);
  await writeFile(file, "---\n---\nname: fake\ndescription: body\n---\n");
  await assert.rejects(loader.discover(), /Invalid/);
  await writeFile(file, "---\nname: real\ndescription: sample\n---\n");
  await loader.discover();
  await rename(directory, join(root, "previous"));
  await mkdir(directory);
  await writeFile(file, "replacement");
  await writeFile(join(directory, "ref.md"), "replacement");
  await assert.rejects(loader.load("real"), /identity changed/);
  await assert.rejects(loader.load("real", "ref.md"), /identity changed/);
});

test("same-volume hard links cannot expose secrets through skill references or SKILL.md", async t => {
  const root = await mkdtemp(join(tmpdir(), "skill-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "review");
  const skillFile = join(dir, "SKILL.md");
  const hidden = join(root, ".env");
  await mkdir(dir);
  const markdown = "---\nname: review\ndescription: Review changes\n---\n";
  await writeFile(skillFile, markdown);
  await writeFile(hidden, markdown + "private");
  const loader = new SkillLoader(root);
  await loader.discover();
  await link(hidden, join(dir, "guide.md"));
  await assert.rejects(loader.load("review", "guide.md"), /Hard-linked/);
  await rename(skillFile, join(dir, "previous.md"));
  await link(hidden, skillFile);
  await assert.rejects(loader.load("review"), /Hard-linked/);
  await assert.rejects(loader.discover(), /Hard-linked/);
});
