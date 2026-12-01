import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const validId = id => { if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(id)) throw Object.assign(new Error("工作流 ID 无效"), { code: "INVALID_ARGUMENT" }); };
export const MAX_WORKFLOW_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const checkpointJson = value => {
  const text = JSON.stringify(value);
  // Reserve space for bounded diagnostics even when the last durable checkpoint is full.
  const diagnosticBytes = value.status === "needs_attention" ? 32 * 1024 : 0;
  if (Buffer.byteLength(text) > MAX_WORKFLOW_CHECKPOINT_BYTES + diagnosticBytes) throw Object.assign(new Error("工作流检查点超过 32 MiB，请拆分流程"), { code: "CHECKPOINT_TOO_LARGE" });
  return text;
};

/** Agent-owned local journal. Contains private inputs/results; never use an untrusted shared path. */
export function openWorkflowStore(filename, { readOnly = false, create = true } = {}) {
  if (!path.isAbsolute(filename)) throw new Error("工作流日志必须使用绝对路径");
  const noLinks = target => {
    for (let current = target; ; current = path.dirname(current)) {
      try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error("工作流日志不能使用符号链接"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (current === path.dirname(current)) break;
    }
  };
  filename = path.resolve(filename);
  const parent = path.dirname(filename);
  noLinks(filename);
  if (!readOnly && create) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  else if (!fs.statSync(filename).isFile()) throw Object.assign(new Error("工作流日志必须为普通文件"), { code: "INVALID_ARGUMENT" });
  for (const candidate of [filename, filename + "-wal", filename + "-shm"]) noLinks(candidate);
  const db = new DatabaseSync(filename, { readOnly });
  let hasControl;
  try {
    db.exec("PRAGMA busy_timeout=5000");
    // Serialize validation and migration so another opener sees the whole schema.
    if (!readOnly) db.exec("BEGIN IMMEDIATE");
    const objects = db.prepare("SELECT name,type,tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
    const tables = objects.filter(row => row.type === "table").map(row => row.name);
    if ((!create || readOnly || objects.length) && (!["workflows", "ownership"].every(name => tables.includes(name)) ||
      objects.some(row => row.type === "table" ? !["workflows", "ownership", "workflow_control"].includes(row.name)
        : row.type !== "index" || row.name !== "workflow_list_order" || row.tbl_name !== "workflows"))) {
      throw Object.assign(new Error("已有数据库不是工作流日志；请另选独立日志文件"), { code: "INVALID_ARGUMENT" });
    }
    if (tables.length) {
      db.prepare("SELECT id,document,revision FROM workflows LIMIT 0").all();
      db.prepare("SELECT id,token,pid,expires FROM ownership LIMIT 0").all();
      if (tables.includes("workflow_control")) db.prepare("SELECT id,pause_requested,request_token FROM workflow_control LIMIT 0").all();
    }
    hasControl = tables.includes("workflow_control") || !readOnly;
    if (!readOnly) {
      if (process.platform !== "win32") fs.chmodSync(filename, 0o600);
      db.exec(`CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)), revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS ownership(id TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS workflow_control(id TEXT PRIMARY KEY, pause_requested INTEGER NOT NULL DEFAULT 0, request_token TEXT NOT NULL)`);
      db.exec("CREATE INDEX IF NOT EXISTS workflow_list_order ON workflows(json_extract(document,'$.updatedAt') DESC,id DESC)");
      db.exec("COMMIT");
      // Switching journal mode can return BUSY immediately after another opener
      // acquires a write lock. Retry within the same five-second lock budget.
      const deadline = performance.now() + 5000;
      const delay = new Int32Array(new SharedArrayBuffer(4));
      for (;;) {
        db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.ceil(deadline - performance.now()))}`);
        try { db.exec("PRAGMA journal_mode=WAL"); break; }
        catch (error) {
          const remaining = deadline - performance.now();
          const primaryCode = typeof error.errcode === "number" ? error.errcode & 0xff : undefined;
          if ((primaryCode !== 5 && primaryCode !== 6) || remaining <= 0) throw error;
          Atomics.wait(delay, 0, 0, Math.min(25, remaining));
        }
      }
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
    }
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close(); throw error;
  }
  // Older journals have no pause table. Reading them must not migrate their schema.
  const controlSource = hasControl ? "workflow_control" : "(SELECT NULL AS id, 0 AS pause_requested WHERE 0)";
  let closed = false;
  const transaction = run => {
    if (closed) throw new Error("工作流日志已关闭");
    db.exec("BEGIN IMMEDIATE");
    try { const value = run(); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };
  const snapshot = id => {
    validId(id);
    const row = db.prepare(`SELECT w.document,w.revision,o.pid,c.pause_requested FROM workflows w
      LEFT JOIN ownership o ON o.id=w.id LEFT JOIN ${controlSource} c ON c.id=w.id WHERE w.id=?`).get(id);
    if (!row) return null;
    return { journal: JSON.parse(row.document), revision: row.revision, active: !!row.pid && alive(row.pid), pauseRequested: row.pause_requested === 1 };
  };
  return {
    acquire(id, initialJournal) {
      validId(id);
      const token = randomUUID();
      const initialText = initialJournal === undefined ? null : checkpointJson(initialJournal);
      let initialPauseToken, created = false;
      transaction(() => {
        const row = db.prepare("SELECT * FROM ownership WHERE id=?").get(id);
        // A suspended live owner cannot be safely stolen: it might still submit a write.
        if (row && alive(row.pid)) throw Object.assign(new Error("此工作流正在其他进程执行"), { code: "BUSY", ownershipConflict: true });
        db.prepare("INSERT OR REPLACE INTO ownership VALUES(?,?,?,?)").run(id, token, process.pid, Date.now() + 30_000);
        // Expose startup and its immutable plan atomically with acquiring execution rights.
        if (initialText !== null) created = db.prepare("INSERT OR IGNORE INTO workflows VALUES(?,?,1)").run(id, initialText).changes > 0;
        initialPauseToken = db.prepare("SELECT request_token FROM workflow_control WHERE id=?").get(id)?.request_token;
      });
      const assertOwner = () => {
        if (!db.prepare("SELECT 1 FROM ownership WHERE id=? AND token=?").get(id, token)) throw new Error("工作流执行权已失效");
      };
      return {
        created,
        load() { assertOwner(); const row = db.prepare("SELECT document FROM workflows WHERE id=?").get(id); return row ? JSON.parse(row.document) : null; },
        save(value, { requestPause = false } = {}) {
          const text = checkpointJson(value);
          transaction(() => {
            assertOwner();
            db.prepare("INSERT INTO workflows VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET document=excluded.document,revision=revision+1").run(id, text);
            if (requestPause) db.prepare("INSERT INTO workflow_control VALUES(?,1,?) ON CONFLICT(id) DO NOTHING").run(id, randomUUID());
            // Completion and consuming any final pause share the same transaction.
            // A later pause observes succeeded and is a no-op.
            if (value.status === "succeeded") db.prepare("DELETE FROM workflow_control WHERE id=?").run(id);
            db.prepare("UPDATE ownership SET expires=? WHERE id=? AND token=?").run(Date.now() + 30_000, id, token);
          });
        },
        pauseRequested() { assertOwner(); return db.prepare("SELECT pause_requested FROM workflow_control WHERE id=?").get(id)?.pause_requested === 1; },
        // A resume only acknowledges the request present when it took ownership.
        // A new pause arriving during handshake must remain pending.
        clearPause() { transaction(() => { assertOwner(); if (initialPauseToken) db.prepare("DELETE FROM workflow_control WHERE id=? AND request_token=?").run(id, initialPauseToken); }); },
        release() { if (!closed) transaction(() => db.prepare("DELETE FROM ownership WHERE id=? AND token=?").run(id, token)); },
      };
    },
    get: snapshot,
    // The control row is separate from the owner's journal. A late checkpoint cannot erase a pause.
    requestPause(id) {
      return transaction(() => {
        const state = snapshot(id);
        if (!state) throw Object.assign(new Error("工作流不存在"), { code: "NOT_FOUND" });
        if (state.journal.status === "succeeded") return state;
        db.prepare("INSERT INTO workflow_control VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET pause_requested=1,request_token=excluded.request_token").run(id, randomUUID());
        if (!state.active && state.journal.status !== "needs_attention") {
          state.journal.status = "paused"; state.journal.updatedAt = new Date().toISOString();
          db.prepare("UPDATE workflows SET document=?,revision=revision+1 WHERE id=?").run(JSON.stringify(state.journal), id);
        }
        return snapshot(id);
      });
    },
    list() { return db.prepare("SELECT id,revision,json_extract(document,'$.status') AS status,json_extract(document,'$.updatedAt') AS updatedAt FROM workflows ORDER BY updatedAt DESC").all(); },
    /** @param {{limit?: number, cursor?: string}} [options] */
    listPage({ limit = 50, cursor } = {}) {
      const invalid = () => { throw Object.assign(new Error("工作流分页参数无效"), { code: "INVALID_ARGUMENT" }); };
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
      let after;
      if (cursor !== undefined) {
        try {
          if (typeof cursor !== "string" || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) invalid();
          after = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
          if (Buffer.from(JSON.stringify(after)).toString("base64url") !== cursor || !Array.isArray(after) || after.length !== 2 ||
            typeof after[0] !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(after[0])) invalid();
          validId(after[1]);
        } catch { invalid(); }
      }
      // The index seeks the bounded page before projecting metadata. Upload bytes,
      // inputs and tool results stay inside SQLite, including for legacy journals.
      const rows = db.prepare(`WITH page AS MATERIALIZED (
        SELECT id,json_extract(document,'$.updatedAt') AS updatedAt FROM workflows
        ${after ? "WHERE json_extract(document,'$.updatedAt') <= ? AND (json_extract(document,'$.updatedAt'),id) < (?,?)" : ""}
        ORDER BY json_extract(document,'$.updatedAt') DESC,id DESC LIMIT ?
      ) SELECT w.id,w.revision,page.updatedAt,o.pid,c.pause_requested,
        json_extract(w.document,'$.status') AS status,
        json_extract(w.document,'$.pauseAfterSteps') AS pauseAfterSteps,
        json_extract(w.document,'$.binding') AS binding,
        json_type(w.document,'$.binding') AS bindingType,
        json_extract(w.document,'$.connection') AS connection,
        json_extract(w.document,'$.error') AS error,
        (SELECT json_group_array(json_object('id',json_extract(p.value,'$.id'),'kind',json_extract(p.value,'$.kind'),'tool',json_extract(p.value,'$.tool')))
          FROM json_each(w.document,'$.plan.steps') p) AS planSteps,
        (SELECT json_group_object(s.key,json_object('status',json_extract(s.value,'$.status'),'error',json_extract(s.value,'$.error'),
          'terminal',json_extract(s.value,'$.terminal'),'jobId',json_extract(s.value,'$.jobId')))
          FROM json_each(w.document,'$.steps') s) AS checkpoints
        FROM page JOIN workflows w ON w.id=page.id
        LEFT JOIN ownership o ON o.id=w.id LEFT JOIN ${controlSource} c ON c.id=w.id
        ORDER BY page.updatedAt DESC,w.id DESC`).all(...(after ? [after[0], ...after] : []), limit + 1);
      const page = rows.slice(0, limit), last = page.at(-1);
      return { items: page.map(row => ({ revision: row.revision, active: !!row.pid && alive(row.pid), pauseRequested: row.pause_requested === 1,
        journal: { id: row.id, status: row.status, updatedAt: row.updatedAt, binding: row.bindingType ? row.binding : undefined,
          ...(row.pauseAfterSteps && { pauseAfterSteps: JSON.parse(row.pauseAfterSteps) }),
          connection: JSON.parse(row.connection ?? "null"), error: JSON.parse(row.error ?? "null"),
          plan: { steps: JSON.parse(row.planSteps) }, steps: JSON.parse(row.checkpoints) } })),
        nextCursor: rows.length > limit ? Buffer.from(JSON.stringify([last.updatedAt, last.id])).toString("base64url") : null };
    },
    close() { db.close(); closed = true; },
  };
}
