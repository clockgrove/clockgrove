import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { withEnvironmentDatabase } from "../infra-plan.mjs";
import { readWorld } from "../world/repository.mjs";
import { root } from "./evidence.mjs";

const { Client } = createRequire(path.join(root, "apps/runtime/package.json"))("pg");

// The deployed schema's tokenizer and exact cosine distance, on fixed inputs only.
// Pad the two signal axes to the embedding dimension in db/schema/15_embeddings.sql.
const corpus = `WITH corpus(id, content, x, y) AS (VALUES
  ('orchard', 'picking orchard apples', 4, 3),
  ('river', 'crossing the river', 0, 1),
  ('mill', 'apples by the mill', 1, 0),
  ('bridge', 'the old crossing', -1, 0)
)`;
const fts = `${corpus}, documents AS (
  SELECT id, clockgrove.cognitive_search_vector(content) AS document,
    clockgrove.actor_memory_query('apple orchard') AS query FROM corpus
)
SELECT id FROM documents WHERE document @@ query
ORDER BY ts_rank(document, query) DESC, id LIMIT 2`;
const pgvector = `${corpus}
SELECT id FROM corpus
ORDER BY (ARRAY[x,y] || array_fill(0, ARRAY[1534]))::public.vector
  OPERATOR(public.<=>) (ARRAY[1,0] || array_fill(0, ARRAY[1534]))::public.vector, id LIMIT 2`;

async function measure(config) {
  // Allow a cold database to wake but fail stalled probes well inside the hosted job.
  const client = new Client({ ...config, connectionTimeoutMillis: 30_000, query_timeout: 30_000 });
  client.on("error", () => {}); // Never print connection parameters on a disconnect.
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '30s'");
    async function baseline(query, expected) {
      const start = performance.now();
      const { rows } = await client.query(query);
      const latencyMs = performance.now() - start;
      const ids = rows.map(({ id }) => id);
      const recall = expected.filter((id) => ids.includes(id)).length / expected.length;
      assert.deepEqual(ids, expected);
      return { recall, latencyMs };
    }
    const baselines = {
      fts: await baseline(fts, ["orchard", "mill"]),
      pgvector: await baseline(pgvector, ["mill", "orchard"]),
    };
    await client.query("COMMIT");
    return baselines;
  } finally {
    await client.end();
  }
}

async function localBaselines() {
  const { applyMigrations, withDisposableDatabase } = await import("../database/lib.mjs");
  return withDisposableDatabase(async ({ tools, environment, withLoopbackTransport }) => {
    await applyMigrations(tools, environment);
    return withLoopbackTransport((port) =>
      measure({
        host: "127.0.0.1",
        port,
        user: "clockgrove_runtime",
        database: environment.PGDATABASE,
        password: environment.PGPASSWORD,
        ssl: false,
      }),
    );
  });
}

async function run() {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  const env = process.env;
  const target = env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  let baselines;
  if (target === undefined) {
    baselines = await localBaselines();
  } else {
    assert.equal(target, "staging");
    const directory = path.resolve(env.CLOCKGROVE_CLOUD_WORLD);
    assert.equal(directory, path.join(root, "worlds/fixture"));
    baselines = await withEnvironmentDatabase(
      target,
      (connectionString) => measure({ connectionString }),
      await readWorld(directory),
    );
  }
  const status = target === undefined ? "hosted only" : "passed";
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "wave6.json"), `${JSON.stringify({ status, baselines })}\n`, {
    flag: "wx",
  });
  console.log(`Wave 6 staging qualification: ${status}`);
}

try {
  await run();
} catch {
  console.error("Wave 6 retrieval qualification failed");
  process.exitCode = 1;
}
