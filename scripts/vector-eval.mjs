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
    const context = (principal, category = "conversation") => `SET LOCAL ROLE clockgrove_runtime;
      SELECT set_config('app.tenant_id','tenant-a',true),
      set_config('app.principal_id',${literal(principal)},true),
      set_config('app.privacy_ceiling',${literal(JSON.stringify({ version: 1, allowedCategories: [category] }))},true);`;
    const jsonLine = (answer) =>
      JSON.parse(
        answer
          .trim()
          .split("\n")
          .find((line) => line.startsWith("{") || line.startsWith("[")),
      );
    let route;
    let writtenItems = 0;
    for (const item of corpus.items) {
      const worldWriter = context("system:world:world-a", "private_cognition");
      const row = jsonLine(
        await sql(`BEGIN; ${worldWriter}
        SELECT to_jsonb(i) FROM clockgrove.cognitive_search i
         WHERE i.tenant_id='tenant-a' AND i.world_id='world-a' AND i.event_id=${literal(item.eventId)};
        COMMIT;`),
      );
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
      const written = await sql(`BEGIN; ${worldWriter}
        SELECT clockgrove.write_cognitive_embedding(${literal(JSON.stringify(payload))}::jsonb); COMMIT;`);
      assert.ok(
        written.trim().split("\n").includes("t"),
        "fixture embedding persisted through system writer",
      );
      writtenItems++;
    }
    const queries = [];
    const samples = { lexical: [], lexicalVector: [] };
    for (const query of corpus.queries) {
      const embedded = await embed(query.text);
      const vector = literal(JSON.stringify(embedded.vector));
      const base = `'tenant-a','session-m1','actor',${literal(query.text)}`;
      const routeArgs = `${literal(route.alias)},${literal(route.version)}`;
      const vectorCandidates = `clockgrove.turn_vector_candidates(${base},${routeArgs},${vector}::public.vector)`;
      const calls = {
        lexical: `clockgrove.turn_retrieval_candidates(${base})`,
        // Within the authorized scope, use semantic as the third feature; retain SQL identity order for ties.
        lexicalVector: `(SELECT coalesce(jsonb_agg(item ORDER BY (item->>'rank')::integer DESC,
          (item->>'relationship')::integer DESC, (item->>'semantic')::double precision DESC NULLS LAST,
          ordinal),'[]'::jsonb) FROM jsonb_array_elements(${vectorCandidates}) WITH ORDINALITY AS c(item,ordinal))`,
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
          const value = jsonLine(result);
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
        const keys = observed.lexicalVector.map((item) => [
          item.source_kind,
          item.source_id,
          item.revision,
          item.chunk_ordinal ?? 0,
          item.source_hash,
        ]);
        const orderedKeys = (order) => `(SELECT jsonb_agg(item_key) FROM
          (SELECT item_key FROM authorized_vectors ORDER BY ${order} LIMIT ${query.k}) top_k)`;
        const distance = `embedding OPERATOR(public.<=>) ${vector}::public.vector`;
        const answer = await sql(`BEGIN; ${context("principal-a")}
          CREATE TEMP TABLE authorized_vectors AS SELECT item_key, embedding::public.vector(1536) AS embedding
          FROM clockgrove.eval_turn_vectors(${base},${routeArgs});
          CREATE INDEX vector_eval_hnsw ON authorized_vectors USING hnsw (embedding public.vector_cosine_ops);
          SET LOCAL enable_seqscan=off;
          EXPLAIN (FORMAT JSON) SELECT item_key FROM authorized_vectors ORDER BY ${distance} LIMIT ${query.k};
          SELECT jsonb_build_object('candidates',(SELECT jsonb_agg(item_key) FROM authorized_vectors),
            'returned',${orderedKeys(distance)},'exact',${orderedKeys(`(${distance})+0, item_key`)},
            'indexBytes',pg_relation_size('vector_eval_hnsw'));
          ROLLBACK;`);
        assert.ok(answer.includes('"Index Name": "vector_eval_hnsw"'), "comparison must use HNSW");
        const { candidates, ...comparison } = JSON.parse(
          answer
            .trim()
            .split("\n")
            .find((line) => line.startsWith("{")),
        );
        approximate = comparison;
        const sortedKeys = (items) => items.map((key) => JSON.stringify(key)).sort();
        assert.deepEqual(sortedKeys(candidates), sortedKeys(keys), "ANN candidate identities");
        const returned = new Set(sortedKeys(approximate.returned));
        approximate.recallAgainstExact =
          sortedKeys(approximate.exact).filter((key) => returned.has(key)).length /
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
    // A query sharing no lexeme still finds the authorized memories by distance (issue 1753), never a
    // forbidden one; a session nonparticipant finds none. Both use the same scoring adapters.
    for (const [principal, text, expected] of [
      ["principal-a", "unmatchedquartz", corpus.authorizedIds],
      ["principal-a2", corpus.queries[0].text, []],
    ]) {
      const search = `'tenant-a','session-m1','actor',${literal(text)}`;
      const base = `${search},${literal(route.alias)},${literal(route.version)}`;
      const control = jsonLine(
        await sql(`BEGIN; ${context(principal)}
        SELECT jsonb_build_array(clockgrove.turn_retrieval_candidates(${search}),clockgrove.turn_vector_candidates(${base},${literal(JSON.stringify(route.vector))}::public.vector),
          (SELECT count(*) FROM clockgrove.eval_turn_vectors(${base})));
        ROLLBACK;`),
      );
      assert.deepEqual([control[0], control[2]], [[], 0]);
      assert.deepEqual(control[1].map((item) => item.source_id).sort(), expected.slice().sort());
      assert.ok(control[1].every((item) => item.rank === 0 && typeof item.semantic === "number"));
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
      indexCoverage: { expectedItems: corpus.items.length, writtenItems },
      route: {
        alias: route.alias,
        version: route.version,
        model: route.model,
        dimension: route.dimension,
      },
      ordering:
        "Authorized scope; lexical rank, relationship and exact cosine descending, then original stable identity order.",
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
