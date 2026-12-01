// Closed-Book Mode helpers. Pure (no DOM): shared by the studio and the tests.
//
// A closed-book drill starts a pattern on an empty whiteboard. The learner still needs to know
// WHAT the design must serve (endpoints + table names) and a freshly dropped component has to run
// on the first Send — without either of those giving the architecture away.

export const DRILL_SECONDS = 15 * 60;

export const blankGraph = () => ({ nodes: [], edges: [] });

/** `900` -> `15:00`. */
export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Split on commas that are not nested inside parentheses. */
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

const TABLE_CONSTRAINT = /^(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i;
const unquote = (s) => String(s || "").replace(/^[`"'[]|[`"'\]]$/g, "");

/** Parse `CREATE TABLE` statements into [{ name, columns: [{ name, type, pk }] }]. */
export function parseSchemaTables(schemaSql) {
  const sql = String(schemaSql || "").replace(/--[^\n]*/g, "");
  const tables = [];
  const head = /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"'[\]\w.]+)\s*\(/gi;
  let m;
  while ((m = head.exec(sql))) {
    let depth = 1;
    let i = head.lastIndex;
    while (i < sql.length && depth > 0) {
      if (sql[i] === "(") depth++;
      else if (sql[i] === ")") depth--;
      i++;
    }
    const body = sql.slice(head.lastIndex, i - 1);
    const pkList = (splitTopLevel(body).find((d) => /^PRIMARY\s+KEY/i.test(d)) || "").match(/\(([^)]*)\)/);
    const tablePks = new Set((pkList ? pkList[1].split(",") : []).map((x) => unquote(x.trim()).toLowerCase()));
    const columns = splitTopLevel(body)
      .filter((d) => !TABLE_CONSTRAINT.test(d))
      .map((d) => {
        const [rawName, ...rest] = d.split(/\s+/);
        const name = unquote(rawName);
        const type = rest.length && !/^(PRIMARY|NOT|NULL|UNIQUE|DEFAULT|CHECK|REFERENCES|COLLATE|GENERATED)$/i.test(rest[0]) ? rest[0].toUpperCase() : "";
        return { name, type, pk: /PRIMARY\s+KEY/i.test(d) || tablePks.has(name.toLowerCase()) };
      })
      .filter((c) => c.name);
    tables.push({ name: unquote(m[1]), columns });
    head.lastIndex = i;
  }
  return tables;
}

const isPattern = (level) => Boolean(level?.code?.startsWith("P"));
const SQL_TYPES = new Set(["database", "authz"]);
const starterOf = (level, type) => (level?.starterGraph?.nodes || []).filter((n) => n.type === type);

/**
 * The contract a design must serve: the level's endpoints (from its sample requests) and the exact
 * SQLite tables / columns (from the NAIVE starter schema, so no reference-only constraint leaks).
 */
export function levelContract(level) {
  const endpoints = [];
  const seen = new Map();
  for (const r of level?.sampleRequests || []) {
    const method = String(r.method || "GET").toUpperCase();
    const path = String(r.path || "").split("?")[0];
    const key = `${method} ${path}`;
    const fields = [...Object.keys(r.query || {}).map((k) => `?${k}`), ...Object.keys(r.body || {})];
    const headers = Object.keys(r.headers || {});
    if (!seen.has(key)) {
      seen.set(key, { method, path, fields: [], headers: [], label: r.label || key });
      endpoints.push(seen.get(key));
    }
    const ep = seen.get(key);
    for (const f of fields) if (!ep.fields.includes(f)) ep.fields.push(f);
    for (const h of headers) if (!ep.headers.includes(h)) ep.headers.push(h);
  }
  const stores = [];
  const seenTables = new Set();
  for (const n of level?.starterGraph?.nodes || []) {
    if (!SQL_TYPES.has(n.type) || !n.config?.schemaSql) continue;
    const tables = parseSchemaTables(n.config.schemaSql).filter((t) => !seenTables.has(`${n.type}:${t.name}`));
    for (const t of tables) seenTables.add(`${n.type}:${t.name}`);
    if (tables.length) stores.push({ type: n.type, component: n.type === "authz" ? "AuthZ DB" : "SQLite DB", tables });
  }
  return { endpoints, stores };
}

/** The level's own schema + seed for a SQLite-backed node type, or null (sandbox / level has none). */
export function levelSchemaFor(level, type, index = 0) {
  if (!isPattern(level) || !SQL_TYPES.has(type)) return null;
  const pool = starterOf(level, type).filter((n) => n.config?.schemaSql);
  if (!pool.length) return null;
  const src = pool[Math.min(index, pool.length - 1)];
  return { schemaSql: src.config.schemaSql, seedSql: src.config.seedSql || "", tables: parseSchemaTables(src.config.schemaSql).map((t) => t.name) };
}

/** The role the level's workers / services run (`search_shard` in B03, `log_runner` in B06, …). */
export function levelPrimaryRole(level, type) {
  if (!isPattern(level)) return null;
  return starterOf(level, type).find((n) => n.config?.role)?.config.role || null;
}

/**
 * Level-aware defaults for a component dropped from the rail. Returns `{ config, summary }` to
 * overlay on the catalog defaults, or null when the catalog default is already right.
 *  - SQLite DB / AuthZ DB: the level's schema + seed rows (the Nth dropped node mirrors the Nth
 *    starter database, so replicas line up too).
 *  - Worker: the level's worker role (+ the shard it serves and its seed documents).
 *  - REST API: the level's service role, so the box runs the level's endpoints.
 *  - Gateway: the level's naive baseline edge settings.
 * Only naive starter values are used — nothing here reveals a reference-only setting.
 */
export function levelNodeDefaults(level, type, graph) {
  if (!isPattern(level)) return null;
  const have = (graph?.nodes || []).filter((n) => n.type === type).length;
  const pool = starterOf(level, type);
  if (!pool.length) return null;
  const src = pool[Math.min(have, pool.length - 1)];
  const code = level.code;

  if (SQL_TYPES.has(type)) {
    const schema = levelSchemaFor(level, type, have);
    if (!schema) return null;
    const config = { schemaSql: schema.schemaSql };
    if (schema.seedSql) config.seedSql = schema.seedSql;
    if (type === "database" && src.config?.role) config.role = src.config.role;
    return { config, summary: `${code} schema${schema.seedSql ? " + seed rows" : ""} loaded (${schema.tables.join(", ")})` };
  }
  if (type === "worker") {
    const role = src.config?.role || levelPrimaryRole(level, "worker");
    if (!role) return null;
    const config = { role };
    if (src.config?.shardId) config.shardId = src.config.shardId;
    if (Array.isArray(src.config?.seedDocs)) config.seedDocs = src.config.seedDocs;
    return { config, summary: `role set to ${role}${config.shardId ? ` · ${config.shardId}` : ""}` };
  }
  if (type === "service") {
    const role = src.config?.role || levelPrimaryRole(level, "service");
    if (!role || role === "generic_rest") return null;
    return { config: { role }, summary: `role set to ${role}` };
  }
  if (type === "gateway" && src.config && Object.keys(src.config).length) {
    // The level's naive edge settings (e.g. B02's check-then-act limiter): enough to run, not to pass chaos.
    return { config: { ...src.config }, summary: `naive ${code} gateway settings` };
  }
  return null;
}

/** Does this SQLite node already carry the level's schema? (hides the "Load level schema" button) */
export function hasLevelSchema(node, schema) {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  return Boolean(schema) && norm(node?.config?.schemaSql) === norm(schema.schemaSql);
}
