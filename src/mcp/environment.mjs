import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

/**
 * Match the launcher's dotenv precedence without retaining file values across CLI invocations.
 * @param {string} projectRoot
 * @param {Record<string, string | undefined>} env
 */
export function readMcpEnvironment(projectRoot, env = process.env) {
  let file = {};
  try { file = parseEnv(fs.readFileSync(path.join(projectRoot, ".env.local"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // Windows process.env is case-insensitive; an ordinary object spread loses that behavior.
  if (process.platform === "win32") {
    return Object.fromEntries([...Object.entries(file), ...Object.entries(env)].map(([key, value]) => [key.toUpperCase(), value]));
  }
  return { ...file, ...env };
}
