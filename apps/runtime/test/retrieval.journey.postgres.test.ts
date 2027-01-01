// test-tier: 1
// test-seconds: 20
// test-claim: A keeper turn about food retrieves its belief and episode, scoped, budgeted and
//   reproducibly
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { createHash } from "node:crypto";
import {
  type ContextInspection,
  type ContextManifestEntry,
  decodeConversationSession,
  decodeOpaqueId,
  type RunWalk,
} from "@clockgrove/contracts";
import {
  PostgreSqlActorDocuments,
  type PostgreSqlClient,
  WORLD_COMMAND_TIMEOUTS,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Issue 486 part 2: a turn retrieves the actor's own beliefs and episodes by lexical search, and its
// manifest cites each; a failed search leaves the turn whole.
const FILE = "apps/runtime/test/retrieval.journey.postgres.test.ts";
const MEMBER = "local-reader-session";
const OPERATOR = "outsider-session-token";
const KEEPER = "fixture.keeper";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
// The keeper's first meal from the snack dish: its search rows' texts (migration 0098).
const BELIEF = "belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500)";
const EPISODE =
  "episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood";
const meal = "fixture.keeper used some of fixture.snack-dish in fixture.neighborhood";
const belief =
  "I believe fixture.snack-dish relieves hunger fixture.keeper (active, confidence 7500)";
const FOOD = "Is the snack dish still full?";
// 2,048 tokens of protected policy and 985 of identity: beside the input (8), one 22-token memory
// fits the 3,072 a turn with history leaves before its quarter for history (4,096 less 1,024), and
// a second does not. A first turn, with no history, has the whole 4,096 and admits both.
const POLICY = "Keep each conversation private. ".repeat(256);
const IDENTITY = "# Keeper\n".padEnd(3_940, "A careful resident. ");

it.skipIf(isNativeWorldOwnerChild())(
  "owns provider, PostgreSQL and workerd",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference+disclose-all", {
      timeoutMs: 480_000,
      queues: true,
      // The member advances the world, talks and inspects; the operator writes Keeper's documents.
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
              SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe',
                    'runtime:world-command', 'runtime:world-inspect', 'runtime:world-ingest'])),
                  privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}';
           INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
             SELECT DISTINCT tenant_id, 'principal-outsider' FROM clockgrove.world_memberships;
           INSERT INTO clockgrove.world_memberships (
             tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
             roles, grants, privacy_ceiling, committed_at
           ) SELECT tenant_id, world_id, timeline_id, space_id, 'principal-outsider',
                    'membership-outsider', 'persona-outsider', roles,
                    grants || ARRAY['runtime:actor-govern'],
                    '{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}',
                    now()
               FROM clockgrove.world_memberships WHERE principal_id = 'principal-runtime';
           INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id,
             principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
           SELECT p.tenant_id, p.world_id, p.timeline_id, p.space_id, m.principal_id,
             'retrieval-membership:' || p.space_id, m.persona_id, m.roles, m.grants,
             m.privacy_ceiling, now()
           FROM clockgrove.timeline_partitions p JOIN clockgrove.world_memberships m
             ON m.tenant_id=p.tenant_id AND m.world_id=p.world_id AND m.timeline_id=p.timeline_id
            AND m.principal_id='principal-runtime'
           WHERE NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships present
             WHERE present.tenant_id=p.tenant_id AND present.world_id=p.world_id
               AND present.timeline_id=p.timeline_id AND present.space_id=p.space_id
               AND present.principal_id=m.principal_id)
           ON CONFLICT DO NOTHING`,
        );
      },
    });
  },
  540_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "a keeper turn about food retrieves its snack-dish belief and episode, scoped, budgeted and reproducible",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object, credential = MEMBER) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, credential);

      // The household fills the dish; the keeper grows hungry and eats, and the cognition pass
      // records the meal's episode and the belief it revises, with their search rows.
      const settle = () =>
        owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
      const indexed = () =>
        owner.sql(
          `SELECT count(*) FROM clockgrove.cognitive_search
            WHERE actor_id = '${KEEPER}' AND content IN ('${BELIEF}', '${EPISODE}')`,
        );
      // The keeper walks to the dish's corner of the grove first, as the perception journey's does.
      const toDish = {
        ...advanceCommand(
          owner.world,
          "walk",
          0n,
          BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states")),
        ),
        type: "movement.start",
        payload: {
          schemaVersion: 1,
          objectId: KEEPER,
          destination: {
            kind: "pose",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [9_000n, 9_000n] },
          },
          unitsPerSecond: 1000n,
        },
      };
      expect((await owner.submit(toDish)).status).toBe(200);
      let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      for (let step = 0; (await indexed()).trim() !== "2" && step < 40; step += 1) {
        at += 21_600_000n;
        expect(
          (await owner.submit(advanceCommand(owner.world, `eat-${step}`, at, null))).status,
        ).toBe(200);
        await settle();
      }
      const ids = JSON.parse(
        await owner.sql(
          `SELECT json_object_agg(source_kind, source_id) FROM clockgrove.cognitive_search
            WHERE actor_id = '${KEEPER}' AND content IN ('${BELIEF}', '${EPISODE}')`,
        ),
      ) as { belief: string; episode: string };
      expect(ids.belief).toMatch(/^belief:[0-9a-f]{64}$/u);
      expect(ids.episode).toMatch(/^episode:[0-9a-f]{64}$/u);

      expect(
        (
          await post(
            "/v1/runtime/actor-documents/change",
            {
              actorId: KEEPER,
              changeSetId: "cs-1",
              operations: [
                { op: "create", path: "identity.md", content: IDENTITY },
                { op: "create", path: "policy.md", content: POLICY },
              ],
            },
            OPERATOR,
          )
        ).status,
      ).toBe(200);
      const open = async () =>
        decodeConversationSession(
          (await post("/v1/runtime/conversations/create", { actorId: KEEPER })).body,
        ).sessionId;
      const talk = async (sessionId: string, messageId: string, text: string) =>
        expect((await post("/v1/runtime/talk", { sessionId, messageId, text })).status).toBe(200);
      const inspect = async (sessionId: string, turn: number) => {
        const answer = await post("/v1/runtime/context/inspect", { sessionId, turn });
        expect(answer.status).toBe(200);
        const inspection = answer.body as ContextInspection;
        // Assembled again from the recorded inputs, the cited rows re-read: the same hash.
        expect(inspection.reassembledHash).toBe(inspection.manifest.manifestHash);
        return inspection.manifest;
      };
      const memory = (kind: "belief" | "episode", text: string, position: number) => ({
        source: kind,
        sourceId: ids[kind],
        version: 1,
        indexVersion: 1,
        label: kind,
        scope: "actor",
        writeClass: null,
        sessionId: null,
        state: "active",
        sourceHash: sha(text),
        tokens: tokens(kind === "episode" ? meal : belief),
        trust: "untrusted",
        rank: { score: expect.any(Number), relationship: 0, position },
      });
      const vectorUnavailable = {
        source: "retrieval",
        sourceId: "vector",
        version: 0,
        label: "retrieval",
        scope: "actor",
        writeClass: null,
        sessionId: null,
        state: "active",
        sourceHash: null,
        tokens: 0,
        decision: "excluded",
        rule: "vector_unavailable",
        section: null,
        trust: "untrusted",
        promptOrder: null,
      };
      const retrieved = (manifest: { entries: readonly ContextManifestEntry[] }) =>
        manifest.entries.filter(
          (entry) =>
            ["belief", "episode", "retrieval"].includes(entry.source) &&
            entry.rule !== "scope_empty",
        );
      const sources = (manifest: { entries: readonly ContextManifestEntry[] }) =>
        manifest.entries
          .filter((entry) => entry.rule !== "scope_empty")
          .map((entry) => [entry.source, entry.label, entry.decision, entry.rule]);

      // Turn 1 has no history, so the whole budget is open: both memories are included, after the
      // documents and before the input.
      const session = await open();
      await talk(session, "s1", FOOD);
      const first = await inspect(session, 1);
      expect(
        first.entries
          .filter((entry) => entry.rule === "scope_empty")
          .map((entry) => [entry.scope, entry.sourceId, entry.decision, entry.tokens]),
      ).toEqual([
        ["relationship", "relationship", "excluded", 0],
        ["neighbourhood", "neighbourhood", "excluded", 0],
      ]);
      expect(retrieved(first)).toEqual([
        vectorUnavailable,
        {
          ...memory("belief", BELIEF, 1),
          decision: "included",
          rule: null,
          section: "untrusted",
          promptOrder: 4,
        },
        {
          ...memory("episode", EPISODE, 2),
          decision: "included",
          rule: null,
          section: "untrusted",
          promptOrder: 5,
        },
      ]);
      for (const entry of retrieved(first)) {
        if (entry.source !== "retrieval") expect(entry.rank?.score).toBeGreaterThan(0);
      }
      expect(first.tokensUsed).toBe(
        tokens(FOOD) +
          tokens("Communication style: warm") +
          2_048 +
          tokens(IDENTITY) +
          tokens(meal) +
          tokens(belief),
      );
      // The prompt holds the actor's cognition, so it is stored as private cognition.
      const walk = (await post("/v1/runtime/runs/inspect", { runId: first.runId })).body as RunWalk;
      expect(walk.runs[0]?.prompt?.privacyClass).toBe("private_cognition");

      // Turn 2 has history: memories are decided against the budget less its reserve, so the
      // second does not fit and is listed, never read, with its rule. History still follows.
      await talk(session, "s2", FOOD);
      const second = await inspect(session, 2);
      expect(retrieved(second)).toEqual([
        vectorUnavailable,
        {
          ...memory("belief", BELIEF, 1),
          decision: "included",
          rule: null,
          section: "untrusted",
          promptOrder: 4,
        },
        {
          ...memory("episode", EPISODE, 2),
          decision: "excluded",
          rule: "token_budget",
          section: null,
          promptOrder: null,
        },
      ]);
      expect(sources(second)).toEqual([
        ["personality", "personality/communication-style:warm", "included", null],
        ["document", "identity.md", "included", null],
        ["document", "policy.md", "included", null],
        ["retrieval", "retrieval", "excluded", "vector_unavailable"],
        ["belief", "belief", "included", null],
        ["episode", "episode", "excluded", "token_budget"],
        ["message", "actor", "included", null],
        ["message", "caretaker", "included", null],
        ["input", "caretaker", "included", null],
      ]);

      // A lexical miss leaves only the vector outage marker in retrieval.
      const quiet = await open();
      await talk(quiet, "q1", "How many acorns?");
      expect(sources(await inspect(quiet, 1))).toEqual([
        ["personality", "personality/communication-style:warm", "included", null],
        ["document", "identity.md", "included", null],
        ["document", "policy.md", "included", null],
        ["retrieval", "retrieval", "excluded", "vector_unavailable"],
        ["input", "caretaker", "included", null],
      ]);

      // Short documents leave room to prove the complete retrieval order through a real turn.
      expect(
        (
          await post(
            "/v1/runtime/actor-documents/change",
            {
              actorId: KEEPER,
              changeSetId: "cs-scope-order",
              operations: [
                { op: "patch", path: "identity.md", expectedVersion: 1, content: "# Keeper" },
                {
                  op: "patch",
                  path: "policy.md",
                  expectedVersion: 1,
                  content: "Keep conversations private.",
                },
              ],
            },
            OPERATOR,
          )
        ).status,
      ).toBe(200);
      const scoped = await open();
      await talk(
        scoped,
        "summary",
        `fixture:propose sessions/${scoped}/summary.md\nThe snack dish is in the hall.`,
      );
      const ingest = async (text: string, world: boolean, operator = false) => {
        const response = await post("/v1/runtime/ingestion/requests", {
          targetSpaceIds: world ? [] : [owner.scope.spaceId],
          ...(world ? { targetWorld: true } : {}),
          privacyClass: operator ? "operator_evidence" : "conversation",
          authorityMode: "participant-testimony",
          retention: "durable",
          refresh: "none",
          clientRequestKey: operator ? "scope-operator" : world ? "scope-world" : "scope-space",
          source: { mediaType: "text/plain", contentBase64: Buffer.from(text).toString("base64") },
        });
        expect(response.status, JSON.stringify(response.body)).toBe(202);
        return (response.body as { requestId: string }).requestId;
      };
      const spaceSource = await ingest("The hall snack dish is replenished.", false);
      const worldSource = await ingest("World reference: the hall snack dish contains food.", true);
      const operatorSource = await ingest(
        "Operator-only: the hall snack dish contains food.",
        false,
        true,
      );
      await expect
        .poll(
          async () =>
            owner.sql(`SELECT string_agg(state || ':' || coalesce(rejection_reason, failure_reason, '-'), ',' ORDER BY request_id) FROM clockgrove.ingestion_requests
        WHERE request_id IN ('${spaceSource}', '${worldSource}', '${operatorSource}')`),
          { timeout: 30_000 },
        )
        .toBe("available:-,available:-,available:-");
      await talk(scoped, "scope-order", FOOD);
      const ordered = await inspect(scoped, 2);
      expect(ordered.entries.some((entry) => entry.sourceId === operatorSource)).toBe(false);
      expect(
        ordered.entries
          .filter(
            (entry) =>
              entry.decision === "included" &&
              (entry.source === "source" ||
                entry.source === "belief" ||
                entry.source === "episode" ||
                entry.label === `sessions/${scoped}/summary.md`),
          )
          .map((entry) => [entry.scope, entry.sourceId]),
      ).toEqual([
        ["session", expect.any(String)],
        ["actor", ids.belief],
        ["actor", ids.episode],
        ["space", spaceSource],
        ["world", worldSource],
      ]);
      expect(
        ordered.entries
          .filter((entry) => entry.source === "source")
          .map((entry) => [
            entry.sourceId,
            entry.chunkOrdinal,
            entry.version,
            entry.indexVersion,
            entry.sourceHash,
            entry.decision,
            entry.rule,
          ]),
      ).toEqual([
        [spaceSource, 0, 1, 1, sha("The hall snack dish is replenished."), "included", null],
        [
          worldSource,
          0,
          1,
          1,
          sha("World reference: the hall snack dish contains food."),
          "included",
          null,
        ],
      ]);

      // Both candidate routes fail: the turn still answers and records the retrieval outage.
      const candidates = "clockgrove.turn_retrieval_candidates(text, text, text, text)";
      const vectorCandidates =
        "clockgrove.turn_vector_candidates(text, text, text, text, text, text, public.vector, jsonb)";
      const routes = `${candidates}, ${vectorCandidates}`;
      await owner.sql(`REVOKE EXECUTE ON FUNCTION ${routes} FROM clockgrove_runtime`);
      try {
        await talk(session, "s3", FOOD);
      } finally {
        await owner.sql(`GRANT EXECUTE ON FUNCTION ${routes} TO clockgrove_runtime`);
      }
      const failed = await inspect(session, 3);
      expect(retrieved(failed)).toEqual([
        { ...vectorUnavailable, sourceId: "actor_memory", rule: "retrieval_unavailable" },
      ]);
      const failedWalk = (await post("/v1/runtime/runs/inspect", { runId: failed.runId }))
        .body as RunWalk;
      expect(failedWalk.runs[0]?.steps.map((s) => [s.kind, s.status])).toEqual([
        ["context_retrieval", "succeeded"],
        ["model_attempt", "succeeded"],
        ["commit", "succeeded"],
      ]);

      // With vector ranking unavailable, the lexical fallback outlives its statement deadline on
      // the runtime's clock: the first candidate read waits on a gate the test holds while the
      // test clock passes the deadline, and the read after it is refused.
      const GATE = 1226;
      await owner.sql(
        `REVOKE EXECUTE ON FUNCTION ${vectorCandidates} FROM clockgrove_runtime;
         ALTER FUNCTION ${candidates} RENAME TO turn_retrieval_candidates_fast;
         CREATE FUNCTION ${candidates} RETURNS jsonb LANGUAGE sql AS
           'SELECT found FROM pg_advisory_xact_lock_shared(${GATE}), clockgrove.turn_retrieval_candidates_fast($1, $2, $3, $4) AS found';
         GRANT EXECUTE ON FUNCTION ${candidates} TO clockgrove_runtime;`,
      );
      try {
        await withClient(owner.fixture.environment, async (gate) => {
          await gate.query(`SELECT pg_advisory_lock(${GATE})`);
          const turn = talk(session, "s4", FOOD);
          turn.catch(() => undefined);
          try {
            await expect
              .poll(
                () =>
                  owner.sql(
                    `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${GATE} AND NOT granted`,
                  ),
                { timeout: 30_000, interval: 10 },
              )
              .toBe("1");
            await owner.clock.advance(WORLD_COMMAND_TIMEOUTS.statementTimeoutMs);
          } finally {
            await gate.query(`SELECT pg_advisory_unlock(${GATE})`);
          }
          await turn;
        });
      } finally {
        await owner.sql(
          `DROP FUNCTION ${candidates};
           ALTER FUNCTION clockgrove.turn_retrieval_candidates_fast(text, text, text, text)
             RENAME TO turn_retrieval_candidates;
           GRANT EXECUTE ON FUNCTION ${vectorCandidates} TO clockgrove_runtime;`,
        );
      }
      const timedOut = await inspect(session, 4);
      expect(retrieved(timedOut)).toEqual(retrieved(failed));
      expect(
        (
          (await post("/v1/runtime/runs/inspect", { runId: timedOut.runId })).body as RunWalk
        ).runs[0]?.steps.map((s) => [s.kind, s.status]),
      ).toEqual(failedWalk.runs[0]?.steps.map((s) => [s.kind, s.status]));
      const accessibilityReads: { requested: unknown; rows: readonly unknown[] }[] = [];
      const page = (cursor?: string, query = FOOD) =>
        withClient(owner.fixture.environment, (client) =>
          withClientTransaction(
            client,
            {
              authorization: {
                tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
                principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
                privacyCeiling: {
                  version: 1,
                  allowedCategories: ["conversation"],
                },
              },
            },
            () => {
              const observed: PostgreSqlClient = {
                async query(text, values) {
                  const result = await client.query(text, values);
                  if (text.includes("actor_memory_accessible_episodes"))
                    accessibilityReads.push({ requested: values?.[2], rows: result.rows });
                  return result;
                },
              };
              return new PostgreSqlActorDocuments(observed).retrievePage(
                owner.scope.tenantId,
                session,
                query,
                (candidates) => candidates,
                {
                  limit: 1,
                  signingKey: new Uint8Array(32).fill(7),
                  ...(cursor === undefined ? {} : { cursor }),
                },
              );
            },
          ),
        );
      const firstPage = await page();
      expect(firstPage).not.toBe("unavailable");
      if (firstPage === "unavailable") throw new Error("paging unavailable");
      expect(firstPage.candidates.map((candidate) => candidate.sourceId)).toEqual([ids.belief]);
      expect(firstPage.nextCursor).toBeDefined();
      const beforeFade = await page(firstPage.nextCursor);
      expect(beforeFade).not.toBe("unavailable");
      if (beforeFade === "unavailable") throw new Error("continuation unavailable");
      expect(beforeFade.candidates.map((candidate) => candidate.sourceId)).toEqual([ids.episode]);
      expect([...beforeFade.texts.values()]).toEqual([meal]);
      expect(accessibilityReads).toEqual([
        { requested: [ids.episode], rows: [{ source_id: ids.episode }] },
      ]);
      // Grow the matching history beyond the snapshot's candidate bound. Continuation must
      // still ask for and return only its captured episode, preserving the archival text.
      await owner.sql(`
        CREATE TEMP TABLE growing AS SELECT event.*, n
          FROM clockgrove.cognitive_events event CROSS JOIN generate_series(1, 128) n
         WHERE event_type='EpisodeRecorded' AND payload->>'episodeId'='${ids.episode}';
        UPDATE growing SET event_id='paging-growth:' || n,
          actor_sequence=n+(SELECT max(actor_sequence) FROM clockgrove.cognitive_events
            WHERE actor_id=growing.actor_id AND timeline_id=growing.timeline_id),
          payload=jsonb_set(payload,'{episodeId}',to_jsonb('paging-growth:' || n));
        UPDATE growing SET payload_hash='sha256:' || encode(sha256(convert_to(payload::text,'UTF8')),'hex');
        INSERT INTO clockgrove.cognitive_events SELECT (jsonb_populate_record(
          NULL::clockgrove.cognitive_events,to_jsonb(growing)-'n')).* FROM growing;
        INSERT INTO clockgrove.cognitive_search (
          tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
          revision,epistemic,content,byte_length,source_hash,principal_id)
        SELECT tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
          revision,epistemic,content,byte_length,source_hash,principal_id
          FROM clockgrove.cognitive_search_journal WHERE event_id LIKE 'paging-growth:%';
        DROP TABLE growing;
      `);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.cognitive_search WHERE event_id LIKE 'paging-growth:%'",
        ),
      ).toBe("128");
      accessibilityReads.length = 0;
      const afterGrowth = await page(firstPage.nextCursor);
      expect(afterGrowth).not.toBe("unavailable");
      if (afterGrowth === "unavailable") throw new Error("grown continuation unavailable");
      expect(afterGrowth.candidates).toEqual(beforeFade.candidates);
      expect(afterGrowth.texts).toEqual(beforeFade.texts);
      expect(afterGrowth.nextCursor === undefined).toBe(beforeFade.nextCursor === undefined);
      expect(accessibilityReads).toEqual([
        { requested: [ids.episode], rows: [{ source_id: ids.episode }] },
      ]);
      accessibilityReads.length = 0;
      const emptyPage = await page(undefined, "pagingemptyquery");
      expect(emptyPage).not.toBe("unavailable");
      if (emptyPage === "unavailable") throw new Error("empty page unavailable");
      expect(emptyPage.candidates).toEqual([]);
      expect(accessibilityReads).toEqual([]);

      await owner.sql(`
        CREATE TEMP TABLE fading AS SELECT * FROM clockgrove.cognitive_events
         WHERE event_type = 'EpisodeRecorded' AND payload->>'episodeId' = '${ids.episode}' LIMIT 1;
        UPDATE fading SET event_id = 'accessibility-inspection-test', event_type = 'EpisodeAccessibilityChanged',
          schema_version = 1, actor_sequence = 1 + (SELECT max(actor_sequence)
            FROM clockgrove.cognitive_events WHERE actor_id = fading.actor_id AND timeline_id = fading.timeline_id),
          payload = jsonb_build_object('episodeId', payload->>'episodeId', 'accessibility', 'inaccessible',
            'consolidationId', 'consolidation-inspection-test', 'simulationTime', simulation_time,
            'provenance', payload->'provenance');
        UPDATE fading SET payload_hash = 'sha256:' || encode(sha256(convert_to(payload::text, 'UTF8')), 'hex');
        INSERT INTO clockgrove.cognitive_events SELECT * FROM fading;
        DROP TABLE fading;
      `);
      accessibilityReads.length = 0;
      const fadedPage = await page(firstPage.nextCursor);
      expect(fadedPage).not.toBe("unavailable");
      if (fadedPage === "unavailable") throw new Error("faded continuation unavailable");
      expect(fadedPage.candidates).toEqual([]);
      expect([...fadedPage.texts]).toEqual([]);
      expect(accessibilityReads).toEqual([{ requested: [ids.episode], rows: [] }]);
      // Archival hydration intentionally remains available even after retrieval accessibility ends.
      const archival = await withClient(owner.fixture.environment, (client) =>
        withClientTransaction(
          client,
          {
            authorization: {
              tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
              principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
            },
          },
          () =>
            new PostgreSqlActorDocuments(client).memories(
              owner.scope.tenantId,
              session,
              beforeFade.candidates,
            ),
        ),
      );
      expect([...archival.values()]).toEqual([meal]);
      const afterFade = await open();
      await talk(afterFade, "faded", FOOD);
      expect(
        retrieved(await inspect(afterFade, 1))
          .filter((entry) => entry.sourceId === ids.belief || entry.sourceId === ids.episode)
          .map((entry) => entry.source),
      ).toEqual(["belief"]);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type = 'EpisodeRecorded' AND payload->>'episodeId' = '" +
            ids.episode +
            "'",
        ),
      ).toBe("1");
      const death = advanceCommand(owner.world, "archive", 10800000000n, null, {
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect((await owner.submit(death)).status).toBe(200);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.events WHERE event_type='lifecycle.died'
        AND payload->>'lifecycleActorId'='${KEEPER}'`),
      ).toBe("1");
      expect(await inspect(session, 1)).toEqual(first);
    });
  },
  480_000,
);
