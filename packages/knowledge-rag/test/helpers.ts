import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { KnowledgeStore } from "../src/index.js";

export function fixture(t: TestContext, options?: ConstructorParameters<typeof KnowledgeStore>[1]) {
  const dir = mkdtempSync(join(tmpdir(), "rag-test-"));
  const root = join(dir, "repo");
  mkdirSync(root);
  const db = join(dir, "test.sqlite");
  const store = new KnowledgeStore(db, options);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function write(path: string, text: string | Buffer) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  }
  return { store, root, db, write };
}
