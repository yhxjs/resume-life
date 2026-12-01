import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const domains = ["resume", "project", "project_material", "application", "interview", "bank_entry", "notebook"];
export const queries = [
  { name: "all", query: "benchmark-all-marker", divisor: 1 },
  { name: "half", query: "benchmark-half-marker", divisor: 2 },
  { name: "sparse", query: "benchmark-sparse-marker", divisor: 97 },
  { name: "none", query: "benchmark-absent-marker", divisor: 0 },
];
export const round = value => Number(value.toFixed(3));
export const now = () => performance.timeOrigin + performance.now();
export function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = p => sorted.length ? round(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]) : null;
  return { samples: values.length, minMs: at(0), p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1), meanMs: values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null };
}
export function assertOwned(config) {
  const temporary = path.resolve(config.temporary);
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temporary).startsWith("resume-life-search-extended-"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(temporary, "benchmark-owner.json"), "utf8")).token, config.token);
  assert.ok(Number.isSafeInteger(config.rows) && config.rows >= 2 && config.rows <= 100_000);
  const directory = path.join(temporary, `case-${config.rows}`);
  assert.equal(process.env.RESUME_LIFE_DATA_DIR, directory);
  return path.join(directory, "resume-life.db");
}
