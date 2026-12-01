import { DatabaseSync, constants as SQLITE_CONSTANTS } from "node:sqlite";

const SAFE_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "foreign_keys",
]);

/**
 * Strips SQL comments and single-quoted string literals so statement-level guards
 * never false-positive on user data (e.g. 'buy a vacuum') while catching obfuscated
 * host-filesystem operations like `VACUUM INTO '/tmp/x'`.
 */
function stripSqlCommentsAndStrings(sql) {
  return String(sql || "")
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");
}

function assertSandboxSqlAllowed(sql) {
  const cleaned = stripSqlCommentsAndStrings(sql);
  if (/\b(VACUUM|ATTACH|DETACH)\b/i.test(cleaned)) {
    throw new Error("File-backed SQL statements (ATTACH, DETACH, VACUUM) are disabled in the in-memory sandbox");
  }
}

/**
 * Creates a strictly memory-isolated SQLite database handle with defensive mode
 * and a SQLite authorizer blocking ATTACH/DETACH, virtual tables, load_extension,
 * and unsafe PRAGMAs.
 */
function createLockedDownDb() {
  const db = new DatabaseSync(":memory:");
  if (typeof db.enableDefensive === "function") {
    db.enableDefensive(true);
  }
  if (typeof db.setAuthorizer === "function") {
    const C = SQLITE_CONSTANTS || {};
    db.setAuthorizer((action, arg1, arg2) => {
      if (
        action === C.SQLITE_ATTACH ||
        action === C.SQLITE_DETACH ||
        action === C.SQLITE_CREATE_VTABLE ||
        action === C.SQLITE_DROP_VTABLE
      ) {
        return C.SQLITE_DENY;
      }
      if (action === C.SQLITE_PRAGMA) {
        const pragmaName = String(arg1 || "").toLowerCase();
        return SAFE_PRAGMAS.has(pragmaName) ? C.SQLITE_OK : C.SQLITE_DENY;
      }
      if (action === C.SQLITE_FUNCTION) {
        const fnName = String(arg2 || "").toLowerCase();
        if (fnName === "load_extension") return C.SQLITE_DENY;
      }
      return C.SQLITE_OK;
    });
  }
  return db;
}

/**
 * Real SQLite runtime backing a single `database` (or `authz`) node on the canvas.
 * Uses Node.js built-in `node:sqlite` (zero native dependencies) in-memory per node.
 */
export class SqliteNodeRuntime {
  constructor(nodeId, config = {}) {
    this.nodeId = nodeId;
    this.config = { ...config };
    this.db = createLockedDownDb();
    this.sqlHistory = [];
    this.term = Number(config.term ?? 1);
    this.fencingHighWater = new Map(); // resourceKey -> highest seen fencing token
    this.lastAppliedSql = "";
    this.lastAppliedSeedSql = "";
    this.schemaError = null;

    if (config.schemaSql) {
      this.applySchema(config.schemaSql, config.seedSql || "");
    }
  }

  /**
   * Builds a fresh candidate in-memory SQLite DB, applies DDL + seed on it, and
   * swaps `this.db` ONLY if both succeed. On error, the existing working database
   * and live rows remain completely intact.
   */
  applySchema(schemaSql, seedSql = "") {
    const candidate = createLockedDownDb();
    try {
      if (schemaSql && schemaSql.trim()) {
        assertSandboxSqlAllowed(schemaSql);
        candidate.exec(schemaSql);
      }
      if (seedSql && seedSql.trim()) {
        assertSandboxSqlAllowed(seedSql);
        candidate.exec(seedSql);
      }
    } catch (err) {
      try {
        candidate.close();
      } catch {
        // ignore close failure on rejected candidate
      }
      this.schemaError = String(err.message || err);
      this.recordSql("DDL", schemaSql || "", 0, `ERROR: ${this.schemaError}`);
      return { ok: false, error: this.schemaError, tables: this.introspect() };
    }

    this.close();
    this.db = candidate;
    this.sqlHistory = [];
    this.fencingHighWater.clear();
    this.schemaError = null;
    this.lastAppliedSql = schemaSql || "";
    this.lastAppliedSeedSql = seedSql || "";
    if (schemaSql && schemaSql.trim()) {
      this.recordSql("DDL", schemaSql.trim(), 0, "ok");
    }
    if (seedSql && seedSql.trim()) {
      this.recordSql("SEED", seedSql.trim(), 0, "ok");
    }
    return { ok: true, tables: this.introspect() };
  }

  recordSql(kind, sql, changes = 0, status = "ok", params = null) {
    const entry = {
      ts: Date.now(),
      kind,
      sql: sql.replace(/\s+/g, " ").trim().slice(0, 400),
      params: params ? JSON.stringify(params).slice(0, 220) : null,
      changes,
      status,
    };
    this.sqlHistory.push(entry);
    if (this.sqlHistory.length > 80) this.sqlHistory.shift();
    return entry;
  }

  run(sql, params = []) {
    try {
      assertSandboxSqlAllowed(sql);
      const stmt = this.db.prepare(sql);
      const res = stmt.run(...params);
      const changes = Number(res.changes ?? 0);
      this.recordSql("WRITE", sql, changes, "ok", params.length ? params : null);
      return {
        ok: true,
        changes,
        lastInsertRowid: res.lastInsertRowid != null ? Number(res.lastInsertRowid) : null,
      };
    } catch (err) {
      const msg = String(err.message || err);
      this.recordSql("WRITE", sql, 0, `ERROR: ${msg}`, params.length ? params : null);
      return { ok: false, error: msg, changes: 0 };
    }
  }

  all(sql, params = []) {
    try {
      assertSandboxSqlAllowed(sql);
      const stmt = this.db.prepare(sql);
      const rows = stmt.all(...params);
      this.recordSql("READ", sql, rows.length, "ok", params.length ? params : null);
      return { ok: true, rows };
    } catch (err) {
      const msg = String(err.message || err);
      this.recordSql("READ", sql, 0, `ERROR: ${msg}`, params.length ? params : null);
      return { ok: false, error: msg, rows: [] };
    }
  }

  get(sql, params = []) {
    const res = this.all(sql, params);
    if (!res.ok) return { ok: false, error: res.error, row: null };
    return { ok: true, row: res.rows[0] || null };
  }

  execRaw(sql) {
    const trimmed = (sql || "").trim();
    if (!trimmed) return { ok: true, rows: [], changes: 0 };
    try {
      assertSandboxSqlAllowed(trimmed);
    } catch (err) {
      const msg = String(err.message || err);
      this.recordSql("EXEC", trimmed, 0, `ERROR: ${msg}`);
      return { ok: false, error: msg };
    }
    const isSelect = /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed);
    if (isSelect) {
      return this.all(trimmed);
    }
    try {
      this.db.exec(trimmed);
      this.recordSql("EXEC", trimmed, 0, "ok");
      return { ok: true, rows: [], tables: this.introspect() };
    } catch (err) {
      const msg = String(err.message || err);
      this.recordSql("EXEC", trimmed, 0, `ERROR: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  /**
   * Checks a monotonic fencing token if the DB enforces fencing.
   * Rejects any write with token < current high-water mark for `resourceKey`.
   */
  checkFencing(resourceKey, token, enforce = true) {
    const prev = this.fencingHighWater.get(resourceKey) || 0;
    const numeric = Number(token ?? 0);
    if (enforce && numeric > 0 && numeric < prev) {
      this.recordSql(
        "FENCE",
        `REJECT stale fencing_token=${numeric} < high_water=${prev} for ${resourceKey}`,
        0,
        "REJECTED_STALE_FENCE"
      );
      return { ok: false, prev, token: numeric };
    }
    if (numeric > prev) {
      this.fencingHighWater.set(resourceKey, numeric);
    }
    return { ok: true, prev, token: numeric };
  }

  /**
   * Returns all user tables, their columns (from PRAGMA table_info), and up to 40 live rows each.
   */
  introspect(rowLimit = 40) {
    try {
      const tables = this.db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all();
      return tables.map((t) => {
        const safeName = t.name.replace(/"/g, '""');
        const cols = this.db.prepare(`PRAGMA table_info("${safeName}")`).all();
        const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM "${safeName}"`).get();
        const rows = this.db.prepare(`SELECT * FROM "${safeName}" LIMIT ?`).all(rowLimit);
        return {
          name: t.name,
          ddl: t.sql,
          rowCount: Number(countRow?.cnt ?? rows.length),
          columns: cols.map((c) => ({
            name: c.name,
            type: c.type || "TEXT",
            pk: Boolean(c.pk),
            notnull: Boolean(c.notnull),
          })),
          rows,
        };
      });
    } catch (err) {
      return [];
    }
  }

  /**
   * Snapshot state for UI inspector.
   */
  snapshot() {
    return {
      nodeId: this.nodeId,
      term: this.term,
      schemaError: this.schemaError,
      tables: this.introspect(30),
      recentSql: this.sqlHistory.slice(-15),
    };
  }

  close() {
    try {
      this.db?.close();
    } catch {
      // ignore already closed
    }
  }
}
