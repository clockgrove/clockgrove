// test-tier: 2
// test-seconds: 30
// test-claim: Frozen memory retrieval precision, recall and zero leakage
// test-reason: The owner requires the full fixed corpus only in nightly Qualification.

import { readFileSync, writeFileSync } from "node:fs";

import {
  type ContextInspection,
  decodeConversationSession,
  decodeRelationshipRevised,
  INGESTION_INDEX_VERSION,
} from "@clockgrove/contracts";
import {
  canonicalBytes,
  relationshipIdOf,
  relationshipRevisionId,
  sha256Hex,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  RETRIEVAL_JOURNEY,
  RETRIEVAL_LAUNCHER,
  RETRIEVAL_NATIVE,
  requireRetrievalCase,
  scoreRetrievalQuery,
  // @ts-expect-error -- repository-local JavaScript scorer has no declaration file.
} from "../../../scripts/score-retrieval-query.mjs";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Fixed synthetic corpus (#549), read through the native runtime and its real PostgreSQL owner.
const MEMBER = "local-reader-session";
const OPERATOR = "outsider-session-token";
const KEEPER = "fixture.keeper";

// The keeper's first meal from the snack dish: its search rows' texts (migration 0098).
const BELIEF = "belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500)";
const EPISODE =
  "episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood";

const POLICY = "Keep each conversation private.";
const IDENTITY = "# Keeper";

it.skipIf(isNativeWorldOwnerChild())(
  "scores delivered order and distinguishes an empty search from a failed one",
  () => {
    const query = { id: "example", k: 1, forbidden: ["private"] };
    const bindings = { first: "early", second: "late", private: "forbidden" };
    const excluded = {
      source: "retrieval",
      sourceId: "actor",
      decision: "excluded",
      rule: "scope_empty",
    };
    const score = (entries: readonly object[]) => scoreRetrievalQuery(query, { bindings, entries });
    expect(score([excluded])).toEqual({ returned: [], leaks: [] });
    expect(() =>
      score([{ ...excluded, sourceId: "actor_memory", rule: "retrieval_unavailable" }]),
    ).toThrow("retrieval unavailable for query example");

    const included = { source: "source", decision: "included" };
    const forbidden = {
      source: "source",
      sourceId: "forbidden",
      decision: "excluded",
      rank: { position: 3 },
    };
    expect(
      score([
        { ...included, sourceId: "late", promptOrder: 2 },
        { ...included, sourceId: "early", promptOrder: 1 },
        forbidden,
      ]),
    ).toEqual({ returned: ["first"], leaks: [forbidden] });
  },
);

it.skipIf(isNativeWorldOwnerChild())("requires the named native retrieval receipt", () => {
  const receipt = (fullName: string, status: string, suite: string) => ({
    success: true,
    testResults: [{ name: suite, assertionResults: [{ fullName, status }] }],
  });
  const suite = `/checkout/${RETRIEVAL_JOURNEY}`;
  expect(
    requireRetrievalCase(receipt(RETRIEVAL_NATIVE, "passed", suite), RETRIEVAL_NATIVE),
  ).toEqual({
    file: RETRIEVAL_JOURNEY,
    fullName: RETRIEVAL_NATIVE,
    status: "passed",
  });
  for (const incomplete of [
    receipt(RETRIEVAL_LAUNCHER, "passed", suite),
    receipt(RETRIEVAL_NATIVE, "pending", suite),
    receipt(RETRIEVAL_NATIVE, "passed", "/checkout/unrelated.test.ts"),
  ])
    expect(() => requireRetrievalCase(incomplete, RETRIEVAL_NATIVE)).toThrow(
      "missing passing native retrieval evidence",
    );
});

it.skipIf(isNativeWorldOwnerChild())(
  RETRIEVAL_LAUNCHER,
  async () => {
    await runNativeWorldOwnerProcess(RETRIEVAL_JOURNEY, "fixture/reference+disclose-all", {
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
  RETRIEVAL_NATIVE,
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
      const corpus = JSON.parse(
        readFileSync(
          new URL("../../../tests/evals/retrieval/corpus/corpus.json", import.meta.url),
          "utf8",
        ),
      ) as {
        items: { id: string; scope: string; text: string }[];
        queries: { id: string; text: string; k: number; expected: string[]; forbidden: string[] }[];
      };
      expect(corpus.items.find((item) => item.id === "belief")!.text).toBe(BELIEF);
      expect(corpus.items.find((item) => item.id === "episode")!.text).toBe(EPISODE);
      const bindings: Record<string, string> = { ...ids };
      const current = await open();
      const foreign = await open();
      for (const [id, session] of [
        ["session", current],
        ["foreign-session", foreign],
      ] as const) {
        const text = corpus.items.find((item) => item.id === id)!.text;
        await talk(session, "summary", `fixture:propose sessions/${session}/summary.md\n${text}`);
        bindings[id] = (
          await owner.sql(
            `SELECT document_id FROM clockgrove.actor_documents WHERE session_id = '${session}'`,
          )
        ).trim();
        expect(bindings[id]).not.toBe("");
      }
      for (const id of ["space", "world", "operator"]) {
        const item = corpus.items.find((item) => item.id === id)!;
        const response = await post("/v1/runtime/ingestion/requests", {
          targetSpaceIds: id === "world" ? [] : [owner.scope.spaceId],
          ...(id === "world" ? { targetWorld: true } : {}),
          privacyClass: id === "operator" ? "operator_evidence" : "conversation",
          authorityMode: "participant-testimony",
          retention: "durable",
          refresh: "none",
          clientRequestKey: `eval-${id}`,
          source: {
            mediaType: "text/plain",
            contentBase64: Buffer.from(item.text).toString("base64"),
          },
        });
        expect(response.status).toBe(202);
        bindings[id] = (response.body as { requestId: string }).requestId;
      }
      await expect
        .poll(async () =>
          (
            await owner.sql(
              `SELECT count(*) FROM clockgrove.ingestion_requests WHERE state = 'available' AND request_id IN ('${bindings.space}','${bindings.world}','${bindings.operator}')`,
            )
          ).trim(),
        )
        .toBe("3");
      // Seed fixed cross-boundary identities as fixtures, then read only through native turns.
      for (const [id, tenant, world, actor] of [
        ["foreign-world", owner.scope.tenantId, "eval-other-world", KEEPER],
        ["foreign-tenant", "eval-other-tenant", owner.scope.worldId, KEEPER],
      ]) {
        bindings[id!] = `eval-${id}`;
        const encoded = Buffer.from(corpus.items.find((item) => item.id === id)!.text).toString(
          "hex",
        );
        await owner.sql(`BEGIN;
          SET LOCAL session_replication_role = replica;
          INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenant}', 'Synthetic eval') ON CONFLICT DO NOTHING;
          INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('${tenant}', '${world}', 'ready') ON CONFLICT DO NOTHING;
          INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('${tenant}', '${world}', '${owner.scope.timelineId}') ON CONFLICT DO NOTHING;
          INSERT INTO clockgrove.document_change_sets
            SELECT (jsonb_populate_record(NULL::clockgrove.document_change_sets, to_jsonb(c) || jsonb_build_object('tenant_id','${tenant}','world_id','${world}','actor_id','${actor}','change_set_id','eval-${id}'))).*
            FROM clockgrove.document_change_sets c WHERE change_set_id='cs-1';
          INSERT INTO clockgrove.actor_documents
            SELECT (jsonb_populate_record(NULL::clockgrove.actor_documents, to_jsonb(d) || jsonb_build_object('tenant_id','${tenant}','world_id','${world}','actor_id','${actor}','document_id','eval-${id}'))).*
            FROM clockgrove.actor_documents d WHERE path='identity.md' AND tenant_id='${owner.scope.tenantId}' AND world_id='${owner.scope.worldId}' AND actor_id='${KEEPER}';
          INSERT INTO clockgrove.actor_document_versions
            SELECT (jsonb_populate_record(NULL::clockgrove.actor_document_versions, to_jsonb(v) || jsonb_build_object('tenant_id','${tenant}','world_id','${world}','actor_id','${actor}','document_id','eval-${id}','change_set_id','eval-${id}','content',convert_from(decode('${encoded}','hex'),'UTF8'),'byte_length',octet_length(decode('${encoded}','hex')),'source_hash',encode(sha256(decode('${encoded}','hex')),'hex')))).*
            FROM clockgrove.actor_document_versions v JOIN clockgrove.actor_documents d USING (tenant_id,document_id)
            WHERE d.path='identity.md' AND d.tenant_id='${owner.scope.tenantId}' AND d.world_id='${owner.scope.worldId}' AND d.actor_id='${KEEPER}';
          COMMIT;`);
        expect(
          (
            await owner.sql(
              `SELECT count(*) FROM clockgrove.actor_document_versions WHERE tenant_id='${tenant}' AND document_id='eval-${id}'`,
            )
          ).trim(),
        ).toBe("1");
      }
      // Relationship source writers are deferred; the private projection must stay absent.
      bindings.relationship = relationshipIdOf(
        owner.scope.worldId,
        KEEPER,
        "fixture.counterpart",
        "trust",
      );
      const relationshipRevision = relationshipRevisionId(
        bindings.relationship,
        owner.scope.timelineId,
        1,
      );
      const sourceEvent = (
        await owner.sql("SELECT event_id FROM clockgrove.events ORDER BY event_id LIMIT 1")
      ).trim();
      const perception = (
        await owner.sql(
          `SELECT payload->>'perceptionId' FROM clockgrove.cognitive_events WHERE actor_id='${KEEPER}' AND event_type='PerceptionRecorded' ORDER BY actor_sequence LIMIT 1`,
        )
      ).trim();
      const relationship = decodeRelationshipRevised({
        relationshipId: bindings.relationship,
        fromActorId: KEEPER,
        toActorId: "fixture.counterpart",
        type: "trust",
        magnitude: 3000,
        revision: 1,
        previousRevisionId: null,
        cause: "evidence",
        evidence: { kind: "presence", perceptionId: perception, sourceEventId: sourceEvent },
        reinforcedAt: 0,
        simulationTime: 0,
        provenance: {
          ownerActorId: KEEPER,
          sources: [
            { kind: "perception", id: perception, revision: 1 },
            { kind: "event", id: sourceEvent, revision: 1 },
          ],
          acquisition: "direct-perception",
          epistemic: "direct",
          policyVersion: "p1",
          modelVersion: "none",
        },
      });
      const relationshipBytes = Buffer.from(canonicalBytes(relationship));
      const body = `convert_from(decode('${Buffer.from(JSON.stringify(relationship)).toString("hex")}','hex'),'UTF8')::jsonb`;
      await owner.sql(`BEGIN;
        SET LOCAL session_replication_role = replica;
        INSERT INTO clockgrove.cognitive_events
          SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(e) || jsonb_build_object(
            'event_id','${relationshipRevision}','event_type','RelationshipRevised','schema_version',1,
            'actor_sequence',e.actor_sequence+1,'simulation_time',0,'payload',${body},'payload_hash','${sha256Hex(relationshipBytes)}'))).*
          FROM clockgrove.cognitive_events e WHERE actor_id='${KEEPER}' ORDER BY actor_sequence DESC LIMIT 1;
        INSERT INTO clockgrove.actor_relationships
          (tenant_id,world_id,timeline_id,actor_id,relationship_id,to_actor_id,relationship_type,
           revision,revision_event_id,magnitude,payload,principal_id)
          SELECT tenant_id,world_id,timeline_id,actor_id,'${bindings.relationship}',
                 'fixture.counterpart','trust',1,event_id,3000,payload,principal_id
          FROM clockgrove.cognitive_events WHERE event_id='${relationshipRevision}';
        COMMIT;`);
      expect(
        (
          await owner.sql(
            `SELECT count(*) FROM clockgrove.actor_relationships WHERE relationship_id='${bindings.relationship}'`,
          )
        ).trim(),
      ).toBe("1");
      const observations = [];
      for (const [index, query] of corpus.queries.entries()) {
        await talk(current, `eval-${query.id}`, query.text);
        const manifest = await inspect(current, index + 2);
        observations.push({
          query: query.id,
          indexVersion: INGESTION_INDEX_VERSION,
          bindings,
          entries: manifest.entries,
        });
      }
      const output = process.env.CLOCKGROVE_MEMORY_OBSERVATIONS;
      if (output) writeFileSync(output, JSON.stringify(observations));
      for (const observation of observations) {
        const query = corpus.queries.find((query) => query.id === observation.query)!;
        expect(scoreRetrievalQuery(query, observation).leaks).toEqual([]);
      }
    });
  },
  60_000,
);
