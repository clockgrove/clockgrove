// For disposable worlds only. Report locations, never matching rows, file names or markers.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { environmentSchema, secretSchema } from "../../infra/environment-schema.ts";
import { parseSource } from "../boundary-run.mjs";
import { psqlQuery } from "./lib.mjs";

export function playerStores(manifest, source) {
  // Optional HTTP services can be absent from the deployed binding manifest.
  // Review all configuration names, without reading configured values.
  const file = parseSource("apps/runtime/src/cloudflare-entry.ts", source);
  const runtime = file.statements.find(
    (node) => ts.isInterfaceDeclaration(node) && node.name.text === "RuntimeEnvironment",
  );
  assert(runtime, "missing runtime environment declaration");
  const inventory = {
    ...manifest,
    runtime: runtime.members.map((member) => member.name.getText(file)),
    environment: Object.keys(environmentSchema.shape),
    declaredSecrets: secretSchema.shape.secrets.element.shape.name.options,
  };
  const stores = [];
  for (const [kind, bindings] of Object.entries(inventory)) {
    if (["crons", "rateLimits"].includes(kind)) continue;
    for (const name of Array.isArray(bindings) ? bindings : Object.keys(bindings))
      stores.push(`${kind}.${name}`);
  }
  return stores.sort();
}

function encodedMarkers(markers) {
  const patterns = new Set();
  function addEncodings(bytes) {
    patterns.add(bytes.toString("hex"));
    patterns.add(bytes.toString("base64"));
    patterns.add(bytes.toString("base64url"));
  }
  for (const marker of markers) {
    addEncodings(Buffer.from(marker));
    if (typeof marker === "string") {
      const escaped = JSON.stringify(marker).slice(1, -1);
      patterns.add(escaped);
      // Command receipts store serialized JSON as bytes, rendered as hex by PostgreSQL.
      if (escaped !== marker) addEncodings(Buffer.from(escaped));
      // A JSON document stored as text is escaped again by to_jsonb(row).
      patterns.add(JSON.stringify(escaped).slice(1, -1));
    }
  }
  return [...patterns];
}

async function scanTables({ tools, environment }, patterns) {
  // Let PostgreSQL quote relation names and marker literals. A single snapshot sees
  // even tables without a tenant or timeline, under every application schema.
  const encoded = Buffer.from(JSON.stringify(patterns)).toString("base64");
  const output = await psqlQuery(
    tools,
    environment,
    `
    \\set QUIET on
    BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
    SET LOCAL row_security = off;
    SET LOCAL bytea_output = 'hex';
    SELECT format(
      'SELECT json_build_object(''table'', %L, ''found'', EXISTS (
         SELECT FROM ONLY %I.%I AS r
         WHERE EXISTS (SELECT FROM json_array_elements_text(%L::json) AS p(value)
                       WHERE strpos(to_jsonb(r)::text, p.value) > 0)
       ))',
       n.nspname || '.' || c.relname, n.nspname, c.relname,
       convert_from(decode('${encoded}', 'base64'), 'UTF8'))
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','m','f')
      AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    ORDER BY n.nspname, c.relname
    \\gexec
    COMMIT;
  `,
    { viaStdin: true },
  );
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// SQLite can split a value across overflow pages. Check logical values too.
function sqliteMatches(file, needles, tables) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    let found = false;
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
      .all()) {
      tables.add(name);
      const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
      rows.setReadBigInts(true);
      for (const row of rows.iterate()) {
        for (const value of Object.values(row)) {
          if (value === null) continue;
          const bytes = Buffer.from(value instanceof Uint8Array ? value : String(value));
          if (needles.some((needle) => bytes.includes(needle))) found = true;
        }
      }
    }
    return found;
  } finally {
    db.close();
  }
}

async function fileMatches(root, needles, tables) {
  let matches = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    assert(entry.isFile() || entry.isDirectory(), "unsupported store entry");
    const name = Buffer.from(entry.name);
    const content = entry.isFile() ? await readFile(file) : undefined;
    const sqlite = content?.subarray(0, 16).toString() === "SQLite format 3\0";
    if (
      (sqlite && sqliteMatches(file, needles, tables)) ||
      needles.some((needle) => name.includes(needle) || content?.includes(needle))
    )
      matches++;
    if (entry.isDirectory()) matches += await fileMatches(file, needles, tables);
  }
  return matches;
}

export async function scanPlayerData(database, roots, markers) {
  assert(
    markers.length && markers.every((marker) => marker.length),
    "supply nonempty fixture markers",
  );
  const patterns = encodedMarkers(markers);
  const needles = [...markers, ...patterns].map((marker) => Buffer.from(marker));
  const tables = await scanTables(database, patterns);
  assert(tables.length, "empty database inventory");
  const files = {};
  const sqlite = new Set();
  for (const [store, root] of Object.entries(roots))
    files[store] = await fileMatches(root, needles, sqlite);
  return {
    sqlite: [...sqlite].sort(),
    tables: tables.map((row) => row.table).sort(),
    matchingTables: tables
      .filter((row) => row.found)
      .map((row) => row.table)
      .sort(),
    files,
  };
}
