// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: Cognitive indexing queue projects canonical items once and turns record authorized
//   semantic rank or lexical vector_unavailable fallback
import { createHash } from "node:crypto";
import {
  assembleContext,
  type ConversationParticipant,
  type IngestionPorts,
  type IngestionWorkflowEnvelope,
  ingestionRequestId,
  ingestionSourceSha256,
  ingestionSystemAuthorization,
  recordedInputs,
  runIngestionStep,
  settleIngestion,
  sourceHash,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, encodeCanonicalNode } from "@clockgrove/contracts";
import {
  EMBEDDING_ROUTE,
  offlineEmbeddings,
  ScriptedEmbeddingAdapter,
} from "@clockgrove/model-gateway";
import {
  ingestionArtifactStore,
  MemoryR2Bucket,
  PostgreSqlActorDocuments,
  PostgreSqlArtifactStore,
  PostgreSqlCognitiveEmbeddings,
  PostgreSqlContextManifests,
  PostgreSqlConversationStore,
  PostgreSqlIngestionStore,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local database fixture.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { cognitiveEmbeddingConsumer, TypedQueueConsumer } from "../src/queues.js";
import { connect, type DatabaseFixture } from "./world-fixture.js";
import { recordWave6Observation } from "./world-owner/wave6-evidence.js";

it("reassembles persisted integer cosine ranks with their original manifest hashes", async () => {
  const inputs = { sessionId: "s", inputMessageId: "m", inputRevision: 0, tokenBudget: 2048 };
  const readInput = async () => "Hello";
  const readMemory = async () => "Memory";
  const { entries } = await assembleContext(
    {
      ...inputs,
      documents: [],
      messages: [],
      retrieved: [
        {
          kind: "episode",
          scope: "actor",
          sourceId: "episode",
          revision: 1,
          sourceHash: sourceHash("Memory"),
          tokens: 2,
          score: 100,
          relationship: 0,
        },
      ],
    },
    readInput,
    readMemory,
  );
  // These hashes were recorded by the integer-writing implementation.
  for (const [semantic, expectedHash] of [
    [-1, "230da2f3d8236922f4e3ae0a0511333628188ef7a6069f44c65c27d6c651e5c7"],
    [0, "d23e6802b4187671ba6d1e5ec85a353efbd8102a6700be5b46e1e684ac8b4529"],
    [1, "40cd281b0d7eac52345aac0511e6fec8574ebd7b5ea40d923018d385896ebe15"],
  ] as const) {
    const stored = entries.map((entry) =>
      entry.rank ? { ...entry, rank: { ...entry.rank, semantic } } : entry,
    );
    const replay = await assembleContext(
      recordedInputs({ ...inputs, entries: stored }),
      readInput,
      readMemory,
    );
    expect(replay.entries.find((entry) => entry.rank)?.rank?.semantic).toBe(semantic);
    expect(replay.manifestHash).toBe(expectedHash);
  }
});

it("pins the production exact embedding lookup plan and delivers authorized vector turns", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    for (const file of [
      "tests/database/seed.sql",
      "tests/database/journal-fixture.sql",
      "tests/evals/vector/fixture.sql",
    ])
      await applySqlFile(fixture.tools, fixture.environment, file);
    const sql = async (query: string) =>
      (await psqlQuery(fixture.tools, fixture.environment, query)).trim();
    const client = connect(fixture.environment);
    const participant: ConversationParticipant = {
      tenantId: decodeOpaqueId("tenant-a", "TenantId"),
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      personaId: decodeOpaqueId("persona-a", "WorldPersonaId"),
      privacyCeiling: { version: 1, allowedCategories: ["conversation", "private_cognition"] },
    };
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const artifacts = new PostgreSqlArtifactStore(client, { keyring });
    let calls = 0;
    const adapter = new ScriptedEmbeddingAdapter("scripted/vector-turn-axes-v1", (text) => {
      calls++;
      const vector = Array<number>(1536).fill(0);
      if (text === "food" || text === "foods") {
        // A normalized 3-4-5 query has fractional cosine against both indexed axes.
        vector[0] = 4;
        vector[1] = 3;
      } else {
        vector[text.startsWith("episode") ? 1 : 0] = 1;
      }
      return vector;
    });
    const route = { ...adapter.route, embed: adapter.embed.bind(adapter) };
    const projection = new PostgreSqlCognitiveEmbeddings(client);
    const queue = cognitiveEmbeddingConsumer(
      new TypedQueueConsumer("cognitive-indexing", {
        async handle() {
          throw new Error("unexpected ingestion message");
        },
      }),
      (item) =>
        projection.index(
          {
            ...participant,
            principalId: decodeOpaqueId(`system:world:${item.worldId}`, "PrincipalId"),
          },
          item,
          route,
          new AbortController().signal,
        ),
    );
    try {
      const sourceScope = decodeBrowserScope({
        tenantId: "tenant-a",
        worldId: "world-a",
        timelineId: "timeline-a",
        spaceId: "space-a",
      });
      const source = new TextEncoder().encode(
        "A source document records reliable vector evidence. ".repeat(20),
      );
      const sourceHash = await ingestionSourceSha256(source);
      const requestId = await ingestionRequestId({
        principalId: participant.principalId,
        ...sourceScope,
        sourceSha256Hex: sourceHash,
        targetSpaceIds: [sourceScope.spaceId],
        clientRequestKey: "vector-source",
      });
      const envelope: IngestionWorkflowEnvelope = {
        ...sourceScope,
        version: 1,
        requestId,
        privacyClass: "conversation",
      };
      const ingestion = new PostgreSqlIngestionStore(client);
      await ingestion.request(participant, {
        ...sourceScope,
        requestId,
        targetSpaceIds: [sourceScope.spaceId],
        principalId: participant.principalId,
        sourceSha256: sourceHash,
        mediaType: "text/plain",
        byteLength: source.length,
        privacyClass: "conversation",
        authorityMode: "unverified-artifact",
        retention: "durable",
        refresh: "none",
        clientRequestKey: "vector-source",
        source,
        correlationId: requestId,
        membershipId: "world-membership-a",
        personaId: "persona-a",
      });
      const bucket = new MemoryR2Bucket();
      const ports: IngestionPorts = {
        store: ingestion,
        artifacts: ingestionArtifactStore(client, { keyring, bucket, eraser: bucket }),
        pdf: {
          name: "unused",
          version: "1",
          async pages() {
            throw new Error("text source requires no PDF extractor");
          },
        },
        enqueueIndex: async (messages) => {
          for (const message of messages)
            await ingestion.indexChunk(
              ingestionSystemAuthorization(envelope),
              envelope,
              message.payload,
            );
        },
      };
      for (let step = 0; step < 12; step++)
        if ((await runIngestionStep(envelope, ports)).disposition === "done") break;
      expect((await ingestion.read(ingestionSystemAuthorization(envelope), envelope))?.state).toBe(
        "available",
      );
      const routing = await client.query("SELECT * FROM clockgrove.next_embedding_sweeps()");
      expect(routing.rows).toContainEqual({ tenant_id: "tenant-a", world_id: "world-a" });
      const next = await client.query("SELECT * FROM clockgrove.next_embedding_sweeps()");
      expect(next.rows).not.toContainEqual({ tenant_id: "tenant-a", world_id: "world-a" });
      const worldReader = {
        ...participant,
        principalId: decodeOpaqueId("system:world:world-a", "PrincipalId"),
      };
      const pending = () => projection.pending(worldReader, "world-a", route.alias, route.version);
      const own = await pending();
      expect(
        own.every((item) => item.tenantId === worldReader.tenantId && item.worldId === "world-a"),
      ).toBe(true);
      expect(new Set(own.map((item) => item.sourceKind))).toEqual(
        new Set(["belief", "episode", "source"]),
      );
      const chunk = own.find((item) => item.sourceKind === "source" && item.sourceId === requestId);
      if (!chunk) throw new Error("missing conversation source fixture");
      const restricted = {
        ...worldReader,
        privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] } as const,
      };
      const vector = Array<number>(route.dimension).fill(0);
      vector[0] = 1;
      await expect(
        withClientTransaction(client, { authorization: restricted }, () =>
          projection.write({
            ...chunk,
            ...EMBEDDING_ROUTE,
            vector,
            sourceSpan: { byteStart: 0, byteEnd: 1039 },
          }),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      for (const item of own) {
        const message = {
          schemaVersion: 2,
          channel: "cognitive-indexing",
          messageId: `embed:${item.sourceId}:${item.revision}`,
          tenantId: item.tenantId,
          worldId: item.worldId,
          timelineId: item.timelineId,
          correlationId: "vector-test",
          attemptHint: 0,
          payload: {
            kind: "embedding",
            version: 1,
            sourceKind: item.sourceKind,
            sourceId: item.sourceId,
            revision: item.revision,
            chunkOrdinal: item.chunkOrdinal,
            sourceHash: item.sourceHash,
          },
        };
        await queue.consume(message, (value) => value);
        await queue.consume(message, (value) => value);
      }
      expect(calls).toBe(own.length);
      expect(await pending()).toEqual([]);
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.cognitive_embeddings WHERE principal_id <> 'system:world:'||world_id OR source_span->>'byteStart' <> '0'",
        ),
      ).toBe("0");
      const embed = (text: string) => adapter.embed({ text, signal: new AbortController().signal });
      const lexical = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(client).retrieve(
          "tenant-a",
          "session-m1",
          "food",
          (items) => items,
        ),
      );
      if (lexical === "unavailable") throw new Error("lexical control unavailable");
      // Existing scripted rows remain usable while the newly selected Google version rebuilds.
      expect(
        await projection.pending(
          worldReader,
          "world-a",
          EMBEDDING_ROUTE.alias,
          EMBEDDING_ROUTE.version,
        ),
      ).toEqual(own);
      const otherVersion = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(client, async (text) => ({
          ...(await embed(text)),
          ...EMBEDDING_ROUTE,
        })).retrieve("tenant-a", "session-m1", "food", (items) => items),
      );
      expect(otherVersion).toEqual(lexical);
      const beforeClosed = calls;
      const noScopes = await new PostgreSqlActorDocuments(client, embed).retrieve(
        "tenant-a",
        "session-m1",
        "food",
        (items) => items,
        { actorId: "fixture.keeper", retrievalScopes: [], withhold: [] },
      );
      expect(noScopes).toEqual({ candidates: [], texts: new Map() });
      expect(calls).toBe(beforeClosed);
      const vectorUnavailable = {
        async query(text: string, values?: readonly unknown[]) {
          if (text.includes("turn_vector_candidates"))
            return client.query(
              "DO $$ BEGIN RAISE EXCEPTION 'mock vector ranking unavailable'; END $$",
            );
          return client.query(text, values);
        },
      };
      const recovered = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(vectorUnavailable, embed).retrieve(
          "tenant-a",
          "session-m1",
          "food",
          (items) => items,
        ),
      );
      expect(recovered).toEqual({ ...lexical, vectorUnavailable: true });
      const semantic = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(client, embed).retrieve(
          "tenant-a",
          "session-m1",
          "food",
          (items) => items,
        ),
      );
      if (semantic === "unavailable") throw new Error("retrieval failed");
      expect(semantic.candidates.map(({ sourceId }) => sourceId).sort()).toEqual(
        ["belief-x", "episode-x", "memory-x-branch"].sort(),
      );
      expect(semantic.candidates.map(({ semantic, ...item }) => item)).toEqual(lexical.candidates);
      expect(semantic.candidates.map((item) => Number(item.semantic))).toEqual([
        expect.closeTo(0.8),
        expect.closeTo(0.6),
        expect.closeTo(0.6),
      ]);
      expect(
        JSON.parse(
          await sql(
            "SELECT source_span FROM clockgrove.cognitive_embeddings WHERE source_kind='source'",
          ),
        ),
      ).toEqual({ byteStart: 0, byteEnd: 1039 });
      // The sibling and hearsay episodes have the same perfect vector as the two
      // visible episodes. The branch's newest belief is withheld by the pack.
      expect(own.map(({ sourceId }) => sourceId)).toEqual(
        expect.arrayContaining(["memory-x-sibling", "episode-x-heard"]),
      );
      const menu: string[] = [];
      const distant = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(client, async () => ({
          ...route,
          vector: [0, 1, ...vector.slice(2)],
        })).retrieve(
          "tenant-a",
          "session-m1",
          "repas",
          (items) => {
            menu.push(...items.map(({ sourceId }) => sourceId));
            return items;
          },
          { actorId: "actor-x", withhold: [{ id: "hidden", kinds: ["belief"] }] },
        ),
      );
      if (distant === "unavailable") throw new Error("semantic retrieval failed");
      expect(menu).toEqual(["episode-x", "memory-x-branch"]);
      expect(
        distant.candidates.map(({ sourceId, score, semantic }) => [sourceId, score, semantic]),
      ).toEqual([
        ["episode-x", 0, "1"],
        ["memory-x-branch", 0, "1"],
      ]);
      expect(
        distant.manifestEntries?.map(({ sourceId, withheldBy }) => [sourceId, withheldBy]),
      ).toEqual([
        ["episode-x", undefined],
        ["memory-x-branch", undefined],
        ["belief-x", "hidden"],
      ]);
      const reader = { ...participant, principalId: decodeOpaqueId("principal-a2", "PrincipalId") };
      const sourceMenu = async () =>
        withClientTransaction(client, { authorization: reader }, async () => {
          const result = await new PostgreSqlActorDocuments(client, embed).retrieve(
            "tenant-a",
            "session-m2",
            "témoignage",
            (items) => items,
            { actorId: "actor-x", withhold: [], retrievalScopes: ["space"] },
          );
          if (result === "unavailable") throw new Error("source retrieval failed");
          return result.candidates.map(({ sourceId, score, semantic }) => [
            sourceId,
            score,
            semantic,
          ]);
        });
      expect(await sourceMenu()).toEqual([]);
      await sql(
        `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE membership_id='world-membership-a2'`,
      );
      expect(await sourceMenu()).toEqual([[requestId, 0, "1"]]);
      const definition = await sql(
        "SELECT pg_get_functiondef('clockgrove.turn_vector_candidates(text,text,text,text,text,text,public.vector,jsonb,jsonb)'::regprocedure)",
      );
      const lookup = definition.match(/SELECT e\.embedding[\s\S]*?e\.version=route_version/)?.[0];
      expect(lookup).toBeDefined();
      const row = JSON.parse(
        await sql("SELECT row_to_json(e) FROM clockgrove.cognitive_embeddings e LIMIT 1"),
      );
      const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
      const candidate = { ...row };
      const statement = lookup!
        .replace("INTO distance", "")
        .replaceAll(/candidate->>'(\w+)'/g, (_: string, key: string) => literal(candidate[key]))
        .replaceAll("query_embedding", `${literal(row.embedding)}::public.vector`)
        .replaceAll("session_row.world_id", literal(row.world_id))
        .replaceAll("origin_timeline", literal(row.timeline_id))
        .replaceAll("route_alias", literal(row.alias))
        .replaceAll("route_version", literal(row.version))
        .replace(/e.tenant_id=t\b/, `e.tenant_id=${literal(row.tenant_id)}`);
      const plan = JSON.parse(await sql(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`))[0].Plan;
      expect(plan["Node Type"]).toBe("Index Scan");
      expect(plan["Index Name"]).toBe("cognitive_embeddings_pkey");
      expect(plan["Actual Rows"]).toBe(1);
      expect(plan.Filter).toBeUndefined();
      for (const key of [
        "tenant_id",
        "world_id",
        "timeline_id",
        "source_kind",
        "source_id",
        "revision",
        "chunk_ordinal",
        "source_hash",
        "alias",
        "version",
      ])
        expect(plan["Index Cond"]).toContain(key);
      const scope = decodeBrowserScope({
        tenantId: "tenant-a",
        worldId: "world-a",
        timelineId: "branch-1",
        spaceId: "space-a",
      });
      for (const mode of ["ready", "failed", "unprojected"]) {
        const available = mode === "ready";
        let queryCalls = 0;
        const store = new PostgreSqlConversationStore(
          client,
          artifacts,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (text) => {
            queryCalls++;
            if (mode === "failed") throw new Error("vector_unavailable");
            if (mode === "unprojected") return { ...(await embed(text)), ...EMBEDDING_ROUTE };
            return embed(text);
          },
        );
        const accepted = await store.acceptTurn(participant, {
          scope,
          sessionId: "session-m1",
          messageId: `vector-${mode}`,
          // The singular is the fixture's exact object id and bypasses embedding.
          text: "foods",
        });
        let fiber = (await store.claimTurn(participant, accepted.fiber!, "vector-owner", 1))!;
        const entries = JSON.parse(
          await sql(
            `SELECT entries FROM clockgrove.context_manifests WHERE run_id='${fiber.runId}'`,
          ),
        );
        expect(entries.some((entry: { rule: string }) => entry.rule === "vector_unavailable")).toBe(
          !available,
        );
        expect(
          entries
            .filter((entry: { source: string }) => ["belief", "episode"].includes(entry.source))
            .map((entry: { sourceId: string }) => entry.sourceId)
            .sort(),
        ).toEqual(["belief-x", "episode-x", "memory-x-branch"].sort());
        const manifest = await withClientTransaction(client, { authorization: participant }, () =>
          new PostgreSqlContextManifests(client).find(scope, { runId: fiber.runId! }),
        );
        for (const entry of manifest!.manifest.entries.filter((entry) => entry.rank)) {
          const candidate = semantic.candidates.find((item) => item.sourceId === entry.sourceId);
          if (!candidate) throw new Error(`unknown ranked source ${entry.sourceId}`);
          expect(entry.rank?.semantic).toBe(available ? candidate.semantic : undefined);
          if (available) expect(typeof entry.rank?.semantic).toBe("string");
        }
        expect(await store.reassemble(participant, scope, manifest!.manifest)).toBe(
          manifest!.manifest.manifestHash,
        );
        // Its owner was lost before the reply was reserved, so the context is read afresh.
        fiber = (await store.claimTurn(participant, fiber, "pre-answer-replacement", 1))!;
        expect(queryCalls).toBe(2);
        fiber = (await store.answerTurn(participant, fiber, {
          text: "Remembered food.",
          command: { capability: "world.command", input: {} },
          usage: { inputTokens: null, outputTokens: null, costMicrousd: null },
        }))!;
        fiber = (await store.claimTurn(participant, fiber, "replacement", 1))!;
        expect(queryCalls).toBe(2);
        expect(
          await sql(
            `SELECT manifest_hash FROM clockgrove.context_manifests WHERE run_id='${fiber.runId}'`,
          ),
        ).toBe(manifest!.manifest.manifestHash);
        fiber = (await store.recordCommand(participant, fiber, async () => ({
          capability: "world.command",
          commandId: null,
          status: "refused",
          code: "capability_refused",
          summary: "Command refused",
        })))!;
        fiber = (await store.commitTurn(participant, fiber))!;
        expect((await store.turnReceipt(participant, fiber)).reply.text).toBe("Remembered food.");
      }
      const abort = new DOMException("caller cancelled", "AbortError");
      await expect(
        withClientTransaction(client, { authorization: participant }, () =>
          new PostgreSqlActorDocuments(client, async () => {
            throw abort;
          }).retrieve("tenant-a", "session-m1", "food", (items) => items),
        ),
      ).rejects.toBe(abort);
      // Delete through the request owner's normal lifecycle. Compare the unaffected index
      // with a fresh build from the canonical sources using the same embedding route.
      const routeScope = `tenant_id='tenant-a' AND world_id='world-a'
        AND alias='${route.alias}' AND version='${route.version}'`;
      const sourceRows = async () =>
        Number(
          await sql(`SELECT count(*) FROM clockgrove.cognitive_embeddings
          WHERE tenant_id='tenant-a' AND world_id='world-a' AND source_kind='source'
            AND source_id='${requestId}'`),
        );
      const snapshot = async () => {
        const rows = await sql(`SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY
          e.timeline_id,e.source_kind,e.source_id,e.revision,e.chunk_ordinal,e.source_hash),'[]'::jsonb)
          FROM clockgrove.cognitive_embeddings e WHERE ${routeScope}
          AND NOT (e.source_kind='source' AND e.source_id='${requestId}')`);
        return {
          count: (JSON.parse(rows) as unknown[]).length,
          hash: `sha256:${createHash("sha256").update(rows).digest("hex")}`,
        };
      };
      const otherRoute = {
        ...offlineEmbeddings.route,
        embed: offlineEmbeddings.embed.bind(offlineEmbeddings),
      };
      expect(
        await projection.index(worldReader, chunk, otherRoute, new AbortController().signal),
      ).toBe("written");
      const deletedSourceRowsBefore = await sourceRows();
      expect(deletedSourceRowsBefore).toBeGreaterThanOrEqual(2);
      const surviving = await snapshot();
      expect(surviving.count).toBeGreaterThan(0);
      await ingestion.requestDeletion(participant, {
        ...sourceScope,
        requestId,
        principalId: participant.principalId,
        correlationId: requestId,
        membershipId: "world-membership-a",
        personaId: "persona-a",
      });
      expect(await settleIngestion(envelope, ports)).toBe("deleted");
      const deletedSourceRowsAfter = await sourceRows();
      expect(deletedSourceRowsAfter).toBe(0);
      const priorCalls = calls;
      expect(await projection.index(worldReader, chunk, route, new AbortController().signal)).toBe(
        "duplicate",
      );
      expect(calls).toBe(priorCalls);
      expect(await snapshot()).toEqual(surviving);
      await sql(`DELETE FROM clockgrove.cognitive_embeddings WHERE ${routeScope}`);
      expect((await snapshot()).count).toBe(0);
      const remaining = await pending();
      expect(remaining).toHaveLength(surviving.count);
      for (const item of remaining)
        await projection.index(worldReader, item, route, new AbortController().signal);
      expect(await pending()).toEqual([]);
      expect(await sourceRows()).toBe(0);
      const rebuilt = await snapshot();
      expect(rebuilt).toEqual(surviving);
      // Twenty closer testimonies name their subject only in the source event.
      const told = encodeCanonicalNode({
        type: "social.told",
        payload: { recipientId: "actor-x", subjectId: "cloud", relation: "appeared" },
      });
      await sql(`INSERT INTO clockgrove.streams VALUES ('tenant-a','world-a','branch-1','partition-a','space-a','told',1,0);
        INSERT INTO clockgrove.events (event_id,tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,
          stream_sequence,partition_sequence,event_type,schema_version,simulation_time,command_id,correlation_id,
          principal_id,privacy_class,payload_hash,attribution,policy_versions,payload,event_bytes)
        SELECT 'told',tenant_id,world_id,'branch-1',partition_id,space_id,'told',1,1,'social.told',2,
          simulation_time,'command-branch-1',correlation_id,principal_id,privacy_class,payload_hash,attribution,
          policy_versions,jsonb_build_object('kernelEvent','${JSON.stringify(told)}'::jsonb),event_bytes
        FROM clockgrove.events WHERE event_id='event-a-public';
        INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,
          event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
        SELECT tenant_id,world_id,timeline_id,actor_id,3+n,'told-'||n,event_type,schema_version,simulation_time,privacy_class,
          jsonb_set(payload,'{provenance,epistemic}','"hearsay"') || jsonb_build_object('episodeId','told-'||n,
            'sourceEventType','social.told','sourceEventId','told','participants',jsonb_build_array('speaker','actor-x')),
          payload_hash,principal_id,command_id,authority_decision_id
        FROM clockgrove.cognitive_events CROSS JOIN generate_series(1,20) n WHERE event_id='memory-x-branch';
        INSERT INTO clockgrove.cognitive_search (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,
          source_kind,source_id,revision,epistemic,content,byte_length,source_hash,principal_id)
        SELECT * FROM clockgrove.cognitive_search_journal WHERE event_id LIKE 'told-%';
        INSERT INTO clockgrove.cognitive_embeddings
        SELECT i.tenant_id,i.world_id,i.timeline_id,i.event_id,i.source_kind,i.source_id,i.revision,0,i.source_hash,
          e.source_span,e.alias,e.version,e.model,e.dimension,e.embedding,i.principal_id
        FROM clockgrove.cognitive_search i CROSS JOIN clockgrove.cognitive_embeddings e
        WHERE i.event_id LIKE 'told-%' AND e.source_event_id='memory-x-branch-belief'`);
      await withClientTransaction(client, { authorization: participant }, async () => {
        const documents = new PostgreSqlActorDocuments(client, async () => ({ ...route, vector }));
        const args = ["tenant-a", "session-m1", "repas"] as const;
        const policy = {
          actorId: "actor-x",
          withhold: [
            { id: "cloud-rule", kinds: ["episode"], about: ["cloud"] },
            { id: "hidden", kinds: ["belief"] },
          ],
        } as const;
        const result = await documents.retrieve(...args, (items) => items, policy);
        if (result === "unavailable") throw new Error("testimony retrieval failed");
        expect(
          result.manifestEntries?.filter((item) => item.withheldBy === "cloud-rule"),
        ).toHaveLength(17);
        expect(result.candidates.map((item) => item.sourceId)).toEqual([
          "episode-x",
          "memory-x-branch",
        ]);
        const pages: string[] = [];
        const page = async (cursor?: string) => {
          const result = await documents.retrievePage(
            ...args,
            (items) => {
              pages.push(...items.map((item) => item.sourceId));
              return items;
            },
            { limit: 1, signingKey: new Uint8Array(32), ...(cursor ? { cursor } : {}) },
            policy,
          );
          if (result === "unavailable") throw new Error("testimony paging failed");
          expect(result.texts.size).toBe(1);
          return result.nextCursor;
        };
        const cursor = await page();
        expect(cursor).toBeDefined();
        expect(await page(cursor)).toBeUndefined();
        expect(pages).toEqual(["episode-x", "memory-x-branch"]);
      });
      // Both principals use persona-a on the live timeline. Only principal-a discovers the dish.
      await sql(`
        INSERT INTO clockgrove_birth.pack_artifact_resources
          (tenant_id,pack_id,pack_version,resource_kind,resource_id,resource_version,path,sha256,content)
        SELECT 'tenant-a','pack','1','policies','visitor',1,'policies/visitor.json',encode(sha256(content),'hex'),content
        FROM (SELECT convert_to('{"type":"clockgrove.visitor-policy","entities":[
          {"id":"snack-dish","name":"Platter","group":"dishes","discoverBy":"touch"},
          {"id":"string","name":"Twine","discoverBy":"touch"}
        ]}','UTF8') AS content) policy;
        INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
          VALUES ('tenant-a','session-m3','principal-a','persona-a');
        INSERT INTO clockgrove.conversation_sessions
          (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
          VALUES ('tenant-a','session-m3','world-a','timeline-a','partition-a','space-a','actor-x','cognitive');
      `);
      const exact = (authorization: ConversationParticipant, session: string, token: string) =>
        withClientTransaction(client, { authorization }, async () => {
          const result = await client.query(
            `SELECT hit->>'source_id' AS id FROM jsonb_array_elements(
              clockgrove.turn_exact_candidates('tenant-a',$1,ARRAY[$2::text],'[]')) hit`,
            [session, token],
          );
          return result.rows;
        });
      // The source event's subject can withhold testimony above, but only perceived
      // participants identify the episode on the exact path.
      expect(await exact(participant, "session-m1", "cloud")).toEqual([]);
      expect(await exact(participant, "session-m1", "speaker")).toHaveLength(20);
      expect(await exact(participant, "session-m3", "Platter")).toEqual([]);
      const recordFinder = (principalId: string, personaId: string, found = "snack-dish") =>
        sql(`
        INSERT INTO clockgrove.partition_state_rows (tenant_id,timeline_id,partition_id,collection,row_key,value)
        VALUES ('tenant-a','timeline-a','partition-a','visitor',
          '${JSON.stringify([principalId, "world-membership-a", personaId])}',
          '["record",[["discoveries",["array",[["string","${found}"]]]]]]')
        ON CONFLICT (tenant_id,timeline_id,partition_id,collection,row_key) DO UPDATE SET value=EXCLUDED.value;
      `);
      await recordFinder("principal-a", "persona-b");
      expect(await exact(participant, "session-m3", "Platter")).toEqual([]);
      await recordFinder("principal-a", "persona-a", "another-dish");
      expect(await exact(participant, "session-m3", "Platter")).toEqual([]);
      // A thing whose ID is a word of the stored form is found no sooner than any other.
      const believeOf = (subject: string) =>
        sql(`SET session_replication_role=replica;
          UPDATE clockgrove.cognitive_events
             SET payload=jsonb_set(payload,'{proposition,subject}','"${subject}"')
           WHERE event_id IN (SELECT event_id FROM clockgrove.cognitive_search WHERE source_id='belief-x')`);
      await believeOf("string");
      expect(await exact(participant, "session-m3", "Twine")).toEqual([]);
      await recordFinder("principal-a", "persona-a", "string");
      expect(await exact(participant, "session-m3", "Twine")).toEqual([{ id: "belief-x" }]);
      await believeOf("snack-dish");
      await recordFinder("principal-a", "persona-a");
      expect(await exact(reader, "session-m2", "snack-dish")).toEqual([{ id: "belief-x" }]);
      expect(await exact(reader, "session-m2", "Platter")).toEqual([]);
      expect(await exact(participant, "session-m3", "Platter")).toEqual([{ id: "belief-x" }]);
      const replacement = new PostgreSqlConversationStore(
        client,
        artifacts,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        embed,
      );
      const beforeRecovery = calls;
      const selected = JSON.stringify(
        distant.candidates.find((item) => item.sourceId === "episode-x"),
      );
      for (const messageId of ["cancel", "lost", "settled"]) {
        const request = { scope: sourceScope, sessionId: "session-m3", messageId, text: "repas" };
        const fiber = (await replacement.acceptTurn(participant, request)).fiber!;
        const callId = `memory-selection:${messageId}`;
        const operation = (expression: string, ...args: string[]) =>
          withClientTransaction(
            client,
            { authorization: participant },
            async () =>
              (
                await client.query(`SELECT clockgrove.${expression} AS result`, [
                  "tenant-a",
                  request.sessionId,
                  messageId,
                  fiber.leaseEpoch,
                  ...args,
                ])
              ).rows[0],
          );
        const reserve = (id: string) =>
          operation("reserve_memory_selection($1,$2,$3,$4,NULL,NULL,1,0,$5)", id);
        const dispatch = async () => {
          expect(await reserve(callId)).toEqual({ result: true });
          expect(
            (await replacement.admitUsage(participant, fiber, "model_call", "memory.selection"))
              .decision,
          ).toBe("admitted");
          expect(await operation("dispatch_memory_selection($1,$2,$3,$4)")).toEqual({
            result: true,
          });
        };
        const settle = () =>
          operation(
            "settle_memory_selection($1,$2,$3,$4,$5::jsonb)",
            JSON.stringify({
              status: "succeeded",
              calls: 1,
              inputTokens: 7,
              outputTokens: 1,
              selected,
            }),
          );
        if (messageId === "settled") {
          const rival = connect(fixture.environment);
          try {
            let reservation: unknown;
            const documents = new PostgreSqlActorDocuments(rival, async () => ({
              ...route,
              vector,
            }));
            const recalled = await withClientTransaction(
              rival,
              { authorization: participant },
              () =>
                documents.retrieve(
                  "tenant-a",
                  request.sessionId,
                  request.text,
                  (items) => items.slice(0, 1),
                  undefined,
                  undefined,
                  participant.principalId,
                  {
                    request: fiber,
                    participant,
                    async select(_, rivalId) {
                      // The other owner finishes between this read and reservation.
                      await dispatch();
                      await settle();
                      reservation = await reserve(rivalId);
                      return undefined;
                    },
                  },
                ),
            );
            expect(reservation).toEqual({ result: false });
            expect(recalled).toMatchObject({
              selectionCallId: callId,
              candidates: [{ sourceId: "episode-x" }],
            });
          } finally {
            await rival.close();
          }
        } else await dispatch();
        if (messageId !== "cancel") {
          const claimed = (await replacement.claimTurn(participant, fiber, "new-owner", 1))!;
          const entries = JSON.parse(
            await sql(
              `SELECT entries FROM clockgrove.context_manifests WHERE run_id='${claimed.runId}'`,
            ),
          );
          expect(entries).toContainEqual(
            expect.objectContaining({
              sourceId: "memory_selection",
              label: callId,
              rule: messageId === "settled" ? "selection_recorded" : "vector_unavailable",
            }),
          );
          if (messageId === "settled")
            expect(entries).toContainEqual(
              expect.objectContaining({ sourceId: "episode-x", decision: "included" }),
            );
        }
        await replacement.cancelTurn(participant, request);
        // A late result cannot replace the lost dispatch or charge it a second time.
        await settle();
        expect(
          await sql(
            "SELECT count(*) FROM clockgrove.usage_reservations WHERE session_id='session-m3'",
          ),
        ).toBe("0");
      }
      expect(calls).toBe(beforeRecovery);
      expect(
        JSON.parse(
          await sql(`SELECT jsonb_agg(jsonb_build_array(status,quantities->'calls',quantities->'inputTokens') ORDER BY status)
        FROM clockgrove.usage_events WHERE session_id='session-m3' AND resource='memory.selection'`),
        ),
      ).toEqual([
        ["succeeded", 1, 7],
        ["unsettled", 1, null],
        ["unsettled", 1, null],
      ]);
      await recordWave6Observation("embeddingRebuild", {
        file: "apps/runtime/test/vector-production.postgres.test.ts",
        fullName:
          "pins the production exact embedding lookup plan and delivers authorized vector turns",
        evidence: {
          deletedSourceId: requestId,
          deletedSourceRowsBefore,
          deletedSourceRowsAfter,
          remainingIndexedItems: rebuilt.count,
          survivingIndexHash: surviving.hash,
          rebuiltIndexHash: rebuilt.hash,
        },
      });
    } finally {
      await client.close();
    }
  });
});
