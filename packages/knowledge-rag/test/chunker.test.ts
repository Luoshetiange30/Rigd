import assert from "node:assert/strict";
import test from "node:test";
import { chunkFile } from "../src/index.js";

test("heading tree skips fenced examples and resets siblings", () => {
  const text = "# A\r\n## B\r\n````ts\n# hidden\n```\n# still hidden\n````\n~~~\n## hidden\n~~~\n#### D\n## E";
  const chunks = chunkFile("a.mdx", text);
  assert.deepEqual(chunks.map(c => [c.headingPath, c.lineStart, c.lineEnd]),
    [["A", 1, 1], ["A > B", 2, 10], ["A > B > D", 11, 11], ["A > E", 12, 12]]);
  assert.deepEqual(chunks, chunkFile("a.mdx", text));
  assert.match(chunks[0].contentHash, /^[a-f0-9]{64}$/);
});

test("symbols keep adjacent comments", () => {
  for (const [ext, source, expected] of [
    ["ts", "export type T = string\n/** foo\n * bar */\nexport async function run() {}\ninterface I {}\nclass A {\n  go() {}\n}", ["T", "run", "I", "A", "go"]],
    ["cpp", "class Box {\n// volume\n  double volume() const { return 1; }\n};\nvoid Box::reset() {}", ["Box", "volume", "reset"]],
    ["hpp", "struct Foo {\n  // detail\n  virtual void draw() const;\n};", ["Foo", "draw"]],
    ["rb", "class A\n# x\ndef self.run!\nend\nend", ["A", "run!"]],
    ["py", "class A:\n    # x\n    def run(self): pass", ["A", "run"]]
  ] as const) {
    const chunks = chunkFile("a." + ext, source);
    assert.deepEqual(chunks.map(c => c.symbol), expected);
    assert.equal(chunks[1].lineStart, 2);
  }
});

test("overlap is line-exact and preserves ancestry", () => {
  const text = "# A\n111\n222\n333\n444";
  const chunks = chunkFile("a.md", text, { maxChunkChars: 11, overlapLines: 1 });
  assert.deepEqual(chunks.map(c => [c.lineStart, c.lineEnd]), [[1, 3], [3, 5]]);
  for (const c of chunks) {
    assert.equal(c.content, text.split("\n").slice(c.lineStart - 1, c.lineEnd).join("\n"));
    assert.equal(c.headingPath, "A");
  }
});

test("a trailing tab closes the first of two consecutive fenced blocks", () => {
  for (const fence of ["\x60\x60\x60", "~~~"]) {
    const text = ["# A", fence, "# hidden", fence + "\t", fence, "# also hidden", fence, "## B"].join("\n");
    assert.deepEqual(chunkFile("example.md", text).map(c => [c.headingPath, c.lineStart, c.lineEnd]),
      [["A", 1, 7], ["A > B", 8, 8]]);
  }
});

test("CommonMark 137: four spaces cannot open or close fenced code", () => {
  for (const newline of ["\n", "\r\n"]) {
    for (const fence of ["\x60\x60\x60", "~~~"]) {
      const text = ["# A", "    " + fence, "## B", "   " + fence + "js", "    " + fence,
        "# inside", fence + " text", "# still inside", "  " + fence + fence[0] + "  ", "## C"].join(newline);
      assert.deepEqual(chunkFile("example.md", text).map(c => [c.headingPath, c.lineStart, c.lineEnd]),
        [["A", 1, 2], ["A > B", 3, 9], ["A > C", 10, 10]]);
    }
  }
});
