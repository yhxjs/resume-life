import fs from "node:fs/promises";
import { realpath } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

// Match the catalog's realpathSync semantics, including Windows 8.3 aliases.
// fs/promises.realpath uses native expansion and may spell the same root differently.
const resolveRoot = promisify(realpath);

/** Observe only previously captured names under the same allowed root; never follow links. */
export async function observeMissingRepositoryFile(root: string, relative: string): Promise<"deleted" | "not-captured"> {
  const parts = relative.split("/");
  if (path.isAbsolute(relative) || parts.some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes(":"))) return "not-captured";
  try {
    const stat = await fs.lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(root, await resolveRoot(root)) !== "") return "not-captured";
  } catch { return "not-captured"; }
  let target = root;
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    try {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) return "not-captured";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "deleted" : "not-captured";
    }
  }
  return "not-captured";
}
