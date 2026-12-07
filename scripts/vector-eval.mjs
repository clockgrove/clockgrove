import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  applyMigrations,
  applySqlFile,
  psqlQuery,
  withDisposableDatabase,
} from "./database/lib.mjs";

const directory = new URL("../tests/evals/vector/", import.meta.url);
const literal = (value) => `'${value.replaceAll("'", "''")}'`;

/** Fixed offline corpus, real authorized SQL, no provider credentials or persistent index changes. */
export async function evaluateVector(embed, { hnsw = false } = {}) {
  const bytes = await readFile(new URL("corpus.json", directory));
  const corpusHash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(corpusHash, (await readFile(new URL("sha256.txt", directory), "utf8")).trim());
  const corpus = JSON.parse(bytes);
  return withDisposableDatabase(async ({ tools, environment }) => {
    await applyMigrations(tools, environment);
    for (const fixture of ["seed.sql", "journal-fixture.sql"])
      await applySqlFile(tools, environment, `tests/database/${fixture}`);
    await applySqlFile(tools, environment, "tests/evals/vector/fixture.sql");
    const sql = (query) => psqlQuery(tools, environment, query, { viaStdin: true });
    const context = (principal) => `SET LOCAL ROLE clockgrove_runtime;
      SELECT set_config('app.tenant_id','tenant-a',true),
      set_config('app.principal_id',${literal(principal)},true),
      set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["conversation"]}',true);`;
    const itemRows = JSON.parse(
      (
        await sql(
          `SELECT jsonb_agg(to_jsonb(i)) FROM clockgrove.cognitive_search i WHERE event_id LIKE 'memory-%'`,
        )
      ).trim(),
    );
    let route;
    for (const row of itemRows) {
      const item = corpus.items.find((item) => item.eventId === row.event_id);
      if (!item) continue;
      assert.equal(row.content, item.text, "embedding input must match canonical indexed content");
      const embedded = await embed(item.text);
      route ??= embedded;
      const payload = {
        ...row,
        chunk_ordinal: 0,
        source_span: {},
        ...embedded,
        embedding: JSON.stringify(embedded.vector),
      };
      delete payload.vector;
      delete payload.inputTokens;
      const written = await sql(`BEGIN; ${context(`system:world:${row.world_id}`)}
        SELECT clockgrove.write_cognitive_embedding(${literal(JSON.stringify(payload))}::jsonb); COMMIT;`);
      assert.ok(
        written.trim().split("\n").includes("t"),
        "fixture embedding persisted through system writer",
      );
    }
    const queries = [];
    const samples = { lexical: [], lexicalVector: [] };
    for (const query of corpus.queries) {
      const embedded = await embed(query.text);
      const vector = literal(JSON.stringify(embedded.vector));
      const base = `'tenant-a','session-m1','actor',${literal(query.text)}`;
      const calls = {
        lexical: `clockgrove.turn_retrieval_candidates(${base})`,
        lexicalVector: `clockgrove.turn_vector_candidates(${base},${literal(route.alias)},${literal(route.version)},${vector}::public.vector)`,
      };
      const observed = {};
      for (const [mode, call] of Object.entries(calls)) {
        // One warm-up, then the corpus-declared repeat count; clock measures SQL, excluding psql startup.
        for (let repeat = 0; repeat <= corpus.repetitions; repeat++) {
          const result = await sql(`BEGIN; ${context("principal-a")}
            WITH started AS MATERIALIZED (SELECT clock_timestamp() at),
            found AS MATERIALIZED (SELECT ${call} rows FROM started)
            SELECT jsonb_build_object('rows',rows,'ms',extract(epoch FROM (clock_timestamp()-(SELECT at FROM started)))*1000) FROM found;
            COMMIT;`);
          const value = JSON.parse(
            result
              .trim()
              .split("\n")
              .find((line) => line.startsWith("{")),
          );
          if (repeat > 0) samples[mode].push(Number(value.ms));
          observed[mode] = value.rows;
        }
        assert.deepEqual(
          observed[mode].map((item) => item.source_id).sort(),
          corpus.authorizedIds.slice().sort(),
        );
        assert.ok(observed[mode].every((item) => !query.forbidden.includes(item.source_id)));
      }
      assert.equal(
        observed.lexicalVector.filter((item) => typeof item.semantic === "number").length,
        corpus.authorizedIds.length,
      );
      for (const item of observed.lexicalVector)
        assert.equal(
          item.semantic,
          query.expected.includes(item.source_id) ? 1 : 0,
          "literal orthogonal fixture cosine score",
        );
      const metrics = Object.fromEntries(
        Object.entries(observed).map(([mode, rows]) => {
          const returned = rows.slice(0, query.k).map((item) => item.source_id);
          return [
            mode,
            {
              returned,
              recallAtK:
                query.expected.filter((id) => returned.includes(id)).length / query.expected.length,
            },
          ];
        }),
      );
      let approximate = null;
      if (hnsw) {
        // Copy only identities already admitted by the owner, before evaluating any ANN distance.
        const keys = observed.lexicalVector.map(
          (item) => `${item.source_kind}:${item.source_id}:${item.revision}`,
        );
        const answer = await sql(`BEGIN;
          CREATE TEMP TABLE authorized_vectors AS SELECT source_id,embedding FROM clockgrove.cognitive_embeddings
          WHERE tenant_id='tenant-a' AND world_id='world-a' AND alias=${literal(route.alias)} AND version=${literal(route.version)}
          AND source_kind||':'||source_id||':'||revision::text IN (${keys.map(literal).join(",")});
          CREATE INDEX vector_eval_hnsw ON authorized_vectors USING hnsw (embedding public.vector_cosine_ops);
          SET LOCAL enable_seqscan=off;
          EXPLAIN (FORMAT JSON) SELECT source_id FROM authorized_vectors ORDER BY embedding OPERATOR(public.<=>) ${vector}::public.vector LIMIT ${query.k};
          SELECT jsonb_build_object('returned',(SELECT jsonb_agg(source_id) FROM (SELECT source_id FROM authorized_vectors ORDER BY embedding OPERATOR(public.<=>) ${vector}::public.vector LIMIT ${query.k}) a),
          'exact',(SELECT jsonb_agg(source_id) FROM (SELECT source_id FROM authorized_vectors ORDER BY (embedding OPERATOR(public.<=>) ${vector}::public.vector)+0,source_id LIMIT ${query.k}) e),
          'indexBytes',pg_relation_size('vector_eval_hnsw'));
          ROLLBACK;`);
        assert.ok(answer.includes('"Index Name": "vector_eval_hnsw"'), "comparison must use HNSW");
        approximate = JSON.parse(
          answer
            .trim()
            .split("\n")
            .find((line) => line.startsWith("{")),
        );
        approximate.recallAgainstExact =
          approximate.exact.filter((id) => approximate.returned.includes(id)).length /
          approximate.exact.length;
      }
      queries.push({
        id: query.id,
        k: query.k,
        expected: query.expected,
        ...metrics,
        hnsw: approximate,
      });
    }
    const indexSize = JSON.parse(
      (
        await sql(
          `SELECT jsonb_build_object('embeddingTableBytes',pg_table_size('clockgrove.cognitive_embeddings'),'embeddingIndexBytes',pg_indexes_size('clockgrove.cognitive_embeddings'))`,
        )
      ).trim(),
    );
    const metrics = Object.fromEntries(
      Object.entries(samples).map(([mode, values]) => {
        values.sort((a, b) => a - b);
        return [
          mode,
          {
            recallAtK: queries.reduce((sum, q) => sum + q[mode].recallAtK, 0) / queries.length,
            latencyMs: {
              p50: values[Math.ceil(values.length * 0.5) - 1],
              p95: values[Math.ceil(values.length * 0.95) - 1],
              samples: values.length,
            },
          },
        ];
      }),
    );
    return {
      suite: "vector",
      corpusHash,
      route: {
        alias: route.alias,
        version: route.version,
        model: route.model,
        dimension: route.dimension,
      },
      ordering:
        "Authorized SQL order; semantic enrichment does not change lexical order in this foundation.",
      costPer1000Items: {
        currency: "USD",
        value: 0,
        basis: "ScriptedEmbeddingAdapter; no provider calls; excludes host and storage costs",
      },
      indexSize,
      hnswEnabled: hnsw,
      metrics,
      queries,
    };
  });
}
