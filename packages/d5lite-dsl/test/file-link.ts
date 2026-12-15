import { symlink } from "node:fs/promises";
import { dirname } from "node:path";

export async function testFileLink(target: string, path: string) {
  try { await symlink(target, path, "file"); }
  catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // Restricted Windows accounts can still exercise a reparse point at the file path.
    await symlink(dirname(target), path, "junction");
  }
}
