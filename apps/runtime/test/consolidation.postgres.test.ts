// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2.6
// test-claim: A consolidation job freezes its manifest, commits byte-identical replayable proposals
//   once across crashes, and once more after an undo, fails a downed model route without writing cognition and opens only when
//   due, in budget and on; adopts bounded cited summary versions only through the world system
//   document writer; reads shared evidence newest first, checking no more events than it needs
import { readFileSync, writeFileSync } from "node:fs";

import {
  assembleContext,
  type ConsolidationJobScope,
  type ConsolidationPorts,
  type ConsolidationStore,
  type ContextSource,
  citedSummaryContent,
  openConsolidation,
  recordedInputs,
  replayConsolidation,
  runConsolidation,
  runConsolidationStep,
} from "@clockgrove/application";
import {
  type CognitiveEventDraft,
  ConsolidationRefusal,
  decodeOpaqueId,
  decodePrivacyCeiling,
  decodeRelationshipRevised,
} from "@clockgrove/contracts";
import {
  beliefIdOf,
  beliefRevisionId,
  canonicalBytes,
  checkConsolidationProposals,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  productionAliases,
  ScriptedDecider,
  type ScriptedDecisionStep,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import {
  BeliefRouteError,
  PostgreSqlActorDocuments,
  PostgreSqlCognitiveJournal,
  PostgreSqlConsolidationStore,
  PostgreSqlJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";
import {
  CONSOLIDATION_CASE,
  scoreConsolidation,
  // @ts-expect-error -- repository-local JavaScript evaluation has no declaration file.
} from "../../../scripts/eval-consolidation.mjs";
import { consolidationSummaryRoute } from "../src/consolidation.js";
import { type DecisionRecorder, gatewayShadowDecider } from "../src/decision-shadow.js";
import {
  authorization,
  type JournalDatabase,
  journalRequest,
  openJournalDatabase,
  run,
} from "./journal-request.js";

import { recordWave6Observation } from "./world-owner/wave6-evidence.js";

const TENANT = "tenant-j-a";
const WORLD = "world-j-a";
const TIMELINE = "timeline-j-a";
const KEEPER = "fixture.keeper";
const DISH = "fixture.snack-dish";
const scope = {
  tenantId: TENANT,
  worldId: WORLD,
  timelineId: TIMELINE,
  spaceId: "space-j-a",
  actorId: KEEPER,
};
const DAY = 86_400_000;
const hash = (value: unknown) => `sha256:${sha256Hex(canonicalBytes(value))}`;
const json = (value: unknown) => `'${JSON.stringify(value)}'::jsonb`;

const provenance = (sources: unknown[]) => ({
  ownerActorId: KEEPER,
  sources,
  acquisition: "direct-perception",
  epistemic: "direct",
  policyVersion: "p1",
  modelVersion: "none",
});
const episode = (n: number, simulationTime: number) => ({
  episodeId: `episode-${n}`,
  provenance: provenance([
    { kind: "perception", id: `perception-${n}`, revision: 1 },
    { kind: "event", id: `event-consumed-${n}`, revision: 1 },
  ]),
  label: "direct",
  perceptionIds: [`perception-${n}`],
  sourceEventId: `event-consumed-${n}`,
  sourceEventType: "resource.consumed",
  salience: { policyVersion: "p1", score: 5000, threshold: 1000, reason: "consumed" },
  simulationTime,
  place: { spaceId: "space-j-a", regionIds: [] },
  participants: [KEEPER, DISH],
});
const proposition = { subject: DISH, relation: "relieves-hunger", object: KEEPER } as const;
const BELIEF = beliefIdOf(WORLD, KEEPER, proposition);
const belief = {
  beliefId: BELIEF,
  provenance: provenance([{ kind: "event", id: "episode-event-1", revision: 1 }]),
  proposition,
  confidence: 7500,
  status: "active",
  revision: 1,
  previousRevisionId: null,
  episodeId: "episode-1",
  evidence: "supports",
  simulationTime: 2000,
};
// The belief is older than episodes 2 and 3, so each of them is one candidate.
const seeded = [
  { eventId: "episode-event-1", type: "EpisodeRecorded", payload: episode(1, 1000) },
  { eventId: beliefRevisionId(BELIEF, TIMELINE, 1), type: "BeliefRevised", payload: belief },
  { eventId: "episode-event-2", type: "EpisodeRecorded", payload: episode(2, 3000) },
  { eventId: "episode-event-3", type: "EpisodeRecorded", payload: episode(3, 4000) },
] as const;
const REVISED = [2, 3].map((revision) => beliefRevisionId(BELIEF, TIMELINE, revision)).sort();

async function seed(database: JournalDatabase): Promise<void> {
  const request = journalRequest("a", "seed", "public_scene", [
    "public_scene",
    "private_cognition",
  ]);
  await run(new PostgreSqlJournal(database.clients[0]!), request);
  const rows = seeded.map(
    ({ eventId, type, payload }, index) =>
      `('${TENANT}', '${WORLD}', '${TIMELINE}', '${KEEPER}', ${index + 1}, '${eventId}', '${type}', 2,
        ${payload.simulationTime}, 'private_cognition', ${json(payload)}, '${hash(payload)}',
        'system:world:${WORLD}', 'command-seed', 'authority-seed')`,
  );
  await database.truth(
    `INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
       event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
       principal_id, command_id, authority_decision_id) VALUES ${rows.join(", ")};
     INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id, revision,
       revision_event_id, confidence, status, payload, principal_id)
     VALUES ('${TENANT}', '${WORLD}', '${TIMELINE}', '${KEEPER}', '${BELIEF}', 1, '${seeded[1].eventId}',
       7500, 'active', ${json(belief)}, 'system:world:${WORLD}')`,
  );
}

async function seedIngestedSources(database: JournalDatabase): Promise<void> {
  for (const n of [1, 2, 3]) {
    await run(
      new PostgreSqlJournal(database.clients[0]!),
      journalRequest("a", `source-${n}`, "public_scene", ["public_scene", "private_cognition"], {
        eventId: `event-consumed-${n}`,
      }),
    );
  }
  const digest = "a".repeat(64);
  await database.truth(`INSERT INTO clockgrove.artifact_data_keys (tenant_id,world_id,privacy_class,key_version,kek_id,wrapped_key)
    VALUES ('${TENANT}','${WORLD}','private_cognition',1,'fixture',decode(repeat('00',61),'hex'));
    INSERT INTO clockgrove.artifact_references (tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,storage_key,byte_length,privacy_class,retention_class,encryption,data_key_version)
    SELECT '${TENANT}','${WORLD}','${TIMELINE}','partition-j-a','space-j-a','ingestion-source:fixture-'||n,'sha256:${digest}','text/plain','durable/'||encode(convert_to('${TENANT}','UTF8'),'hex')||'/sha256/${digest}',29,'private_cognition','durable','aes-256-gcm-v1',1 FROM generate_series(1,3) n;
    INSERT INTO clockgrove.ingestion_requests (tenant_id,world_id,timeline_id,partition_id,space_id,request_id,principal_id,source_sha256,media_type,byte_length,privacy_class,authority_mode,target_space_ids,retention,refresh,client_request_key,request_hash,state,artifact_id,extractor,extractor_version,extractable_characters,observation,observation_interpretation,command_id,authority_decision_id)
    SELECT '${TENANT}','${WORLD}','${TIMELINE}','partition-j-a','space-j-a','ingestion:'||repeat(n::text,64),'principal-j-a','${digest}','text/plain',29,'private_cognition','trusted-external-observation',ARRAY['space-j-a'],'durable','none','source-'||n,'${digest}','available','ingestion-source:fixture-'||n,'fixture','1',1,
      jsonb_build_object('observationId','observation-'||n,'rawArtifactId','ingestion-source:fixture-'||n,'rawSha256','${digest}','freshness','fresh'),
      jsonb_build_object('observationId','observation-'||n,'principalId','principal-j-a','status','accepted','commandId','command-source-'||n),'command-seed','authority-seed'
    FROM generate_series(1,3) n;`);
}

const SUPPORTS: ScriptedDecisionStep = {
  kind: "answer",
  answer: { type: "choice", label: "supports", confidence: 0.9 },
};

/** A seeded fresh database and ports whose decider plays `script` through the model gateway. */
async function world(
  script: readonly ScriptedDecisionStep[] = [SUPPORTS, SUPPORTS],
  store: (client: PostgreSqlClient) => ConsolidationStore = (client) =>
    new PostgreSqlConsolidationStore(client),
  record?: DecisionRecorder,
) {
  const database = await openJournalDatabase(1);
  await seed(database);
  const alias = decisionAlias({ alias: "consolidation-evidence", model: "scripted/consolidation" });
  const decider = new ScriptedDecider({ [alias.route.id]: script });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: { "vercel-ai-gateway": decider },
    budget: new InMemoryModelBudget(() => 1_000_000),
    accounting: { record: () => undefined, recordDecision: () => undefined },
  });
  const ports: ConsolidationPorts = {
    store: store(database.clients[0]!),
    decider: gatewayShadowDecider(
      gateway,
      { tenantId: TENANT, worldId: WORLD, actorId: KEEPER },
      record,
    ),
    policy: DEFAULT_CONSOLIDATION_POLICY,
    beliefPolicy: DEFAULT_BELIEF_POLICY,
  };
  return { database, decider, ports };
}

async function openJob(ports: ConsolidationPorts, simulationTime = 10_000) {
  const opened = await openConsolidation(ports, { scope, simulationTime });
  if (opened.status !== "opened") throw new Error(`expected opened, got ${opened.status}`);
  return opened.job.consolidationId;
}

const committedEvents = (database: JournalDatabase) =>
  database.truth(
    `SELECT string_agg(event_id || ' ' || event_type || ' ' || payload_hash || ' ' || payload::text, ';'
       ORDER BY event_id) FROM clockgrove.cognitive_events WHERE command_id <> 'command-seed'`,
  );
const counts = (database: JournalDatabase) =>
  database.truth(
    `SELECT count(*) || '/' || count(DISTINCT event_id) || '/'
       || count(*) FILTER (WHERE event_type = 'ConsolidationRecorded') FROM clockgrove.cognitive_events`,
  );

describe("consolidation jobs over PostgreSQL", () => {
  it("shares only public family, space and world inputs through governed scope-owned summaries", async () => {
    const { database, ports } = await world();
    try {
      const client = database.clients[0]!;
      const publicIds = ["public-parent-one", "public-parent-two"];
      for (const [index, eventId] of publicIds.entries()) {
        const payload = {
          actor: index === 0 ? KEEPER : "fixture.child",
          fact: index === 0 ? "The keeper is a parent." : "The child belongs to the household.",
        };
        const request = journalRequest("a", `shared-${index}`, "public_scene", ["public_scene"], {
          eventId,
          payload,
        });
        request.events[0]!.payloadHash = hash(payload);
        request.events[0]!.simulationTime = String(20_000 + index);
        await run(new PostgreSqlJournal(client), request);
      }
      const whisper = {
        kind: "whisper",
        spaceId: "space-j-a",
        text: "Private words.",
        witnesses: [],
        recipientPersonaId: "persona-shared",
        recipientPrincipalId: "principal-j-a",
        recipientWorldMembershipId: "member-shared",
      };
      const speech = journalRequest("a", "whisper", "public_scene", ["public_scene"], {
        eventId: "shared-whisper",
        payload: whisper,
      });
      Object.assign(speech.events[0]!, {
        type: "VisitorSpeech",
        payloadHash: hash(whisper),
        simulationTime: "20500",
      });
      await run(new PostgreSqlJournal(client), speech);
      const secret = {
        actor: KEEPER,
        relationship: "Private distrust must never reach a shared model",
      };
      const privateRelationship = decodeRelationshipRevised({
        relationshipId: `relationship:${"c".repeat(64)}`,
        fromActorId: KEEPER,
        toActorId: "fixture.child",
        type: "trust",
        magnitude: 3000,
        revision: 1,
        previousRevisionId: null,
        cause: "evidence",
        evidence: {
          kind: "presence",
          perceptionId: "perception-1",
          sourceEventId: "event-consumed-1",
        },
        reinforcedAt: 1000,
        simulationTime: 1000,
        provenance: provenance([
          { kind: "perception", id: "perception-1", revision: 1 },
          { kind: "event", id: "event-consumed-1", revision: 1 },
        ]),
      });
      await database.truth(`INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}',5,'relationship-cognition','RelationshipRevised',1,1000,'private_cognition',${json(privateRelationship)},'${hash(privateRelationship)}','system:world:${WORLD}','command-seed','authority-seed')`);
      const privateRequest = journalRequest(
        "a",
        "shared-secret",
        "private_cognition",
        ["private_cognition"],
        { eventId: "relationship-private", payload: secret },
      );
      privateRequest.events[0]!.payloadHash = hash(secret);
      privateRequest.events[0]!.simulationTime = "21000";
      await run(new PostgreSqlJournal(client), privateRequest);
      await database.truth(`INSERT INTO clockgrove.graph_nodes (tenant_id,world_id,timeline_id,node_id,node_kind,first_event_id,access_class,principal_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}','actor','public-parent-one','public_scene','system:world:${WORLD}'),
               ('${TENANT}','${WORLD}','${TIMELINE}','fixture.child','actor','public-parent-one','public_scene','system:world:${WORLD}');
        INSERT INTO clockgrove.graph_edges (tenant_id,world_id,timeline_id,edge_id,edge_type,from_node,to_node,source_event_id,valid_from,recorded_from,access_class,principal_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','family-one','parent-of','${KEEPER}','fixture.child','public-parent-one',0,now(),'public_scene','system:world:${WORLD}'),
               ('${TENANT}','${WORLD}','${TIMELINE}','family-two','parent-of','fixture.child','${KEEPER}','public-parent-two',0,now(),'public_scene','system:world:${WORLD}');
        INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','space-j-a','principal-j-a','member-shared','persona-shared','{}',ARRAY['runtime:world-observe','runtime:world-inspect'],'{"version":1,"allowedCategories":["public_scene"]}',now());`);
      const proposal = {
        sentences: [
          { text: "The keeper is a parent.", cites: ["public-parent-one"] },
          { text: "The child belongs to the household.", cites: ["public-parent-two"] },
        ],
      };
      const alias = productionAliases("consolidation.summary", "unused")[0]!;
      const provider = new ScriptedModelProvider({
        [alias.routes[0]!.id]: [
          proposal,
          proposal,
          proposal,
          { sentences: [{ text: "Private actor claim.", cites: ["episode-event-1"] }] },
          {
            sentences: [{ text: "Private relationship claim.", cites: ["relationship-cognition"] }],
          },
          { sentences: [{ text: "A traveler reports rain.", cites: ["public-other-space"] }] },
          { sentences: [{ text: "The keeper reports sunshine.", cites: ["public-new-local"] }] },
        ].map((output) => ({
          kind: "reply" as const,
          chunks: [JSON.stringify(output)],
          inputTokens: 100,
          outputTokens: 100,
        })),
      });
      const gateway = createModelGateway({
        aliases: [{ ...alias, routes: [alias.routes[0]!] }],
        adapters: { "vercel-ai-gateway": provider },
        budget: new InMemoryModelBudget(() => 1_000_000),
        accounting: { record: () => undefined },
      });
      const scopes: ConsolidationJobScope[] = [
        { ...scope, actorId: null, audience: { kind: "space", id: "space-j-a" } },
        { ...scope, actorId: null, audience: { kind: "world", id: WORLD } },
        { ...scope, actorId: null, audience: { kind: "family", id: KEEPER } },
      ];
      const shared: ConsolidationPorts = {
        ...ports,
        policy: { ...ports.policy, maxManifestItems: 2 },
        summarize: async (input) => {
          expect([...input.sources.keys()].sort()).toEqual([
            "public-parent-one",
            "public-parent-two",
          ]);
          if (input.job.audience?.kind === "family") {
            expect(input.sources.get("public-parent-one")).toEqual({
              payload: { actor: KEEPER, fact: "The keeper is a parent." },
              familyFacts: [
                { edgeId: "family-one", type: "parent-of", from: KEEPER, to: "fixture.child" },
              ],
            });
            expect(
              input.manifest.publicSources?.find((source) => source.eventId === "public-parent-one")
                ?.familyFacts,
            ).toEqual([
              { edgeId: "family-one", type: "parent-of", from: KEEPER, to: "fixture.child" },
            ]);
          }
          expect(input.manifest.items).toEqual([]);
          expect(input.manifest.maintenance).toBeUndefined();
          return consolidationSummaryRoute(gateway, {
            tenantId: TENANT,
            worldId: WORLD,
            actorId: null,
            audience: input.job.audience!,
          })(input);
        },
      };
      for (const sharedScope of scopes) {
        const opened = await openConsolidation(shared, {
          scope: sharedScope,
          simulationTime: 30_000,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        const id = opened.job.consolidationId;
        const outcome = await runConsolidation(shared, sharedScope, id);
        expect(outcome.state, JSON.stringify(await shared.store.read(sharedScope, id))).toBe(
          "committed",
        );
        const job = (await shared.store.read(sharedScope, id))!;
        expect(job.summary).toEqual(proposal);
        expect(
          replayConsolidation(
            job,
            await shared.store.payloads(sharedScope, publicIds),
            shared.beliefPolicy,
            [],
          ).matches,
        ).toBe(true);
        await runConsolidation(shared, sharedScope, id);
      }
      expect(provider.calls).toHaveLength(3);
      const rawJobs = async (auth: ReturnType<typeof reader>) =>
        withClientTransaction(
          client,
          { authorization: auth },
          async () =>
            (
              await client.query(
                "SELECT consolidation_id,manifest,summary FROM clockgrove.consolidation_jobs WHERE actor_id IS NULL AND state='committed'",
              )
            ).rows.length,
        );
      for (const offset of [1, 2]) {
        const malicious = {
          ...shared,
          summarize: consolidationSummaryRoute(gateway, {
            tenantId: TENANT,
            worldId: WORLD,
            actorId: null,
            audience: { kind: "family" as const, id: KEEPER },
          }),
        };
        const opened = await openConsolidation(malicious, {
          scope: scopes[2]!,
          simulationTime: DAY * offset,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        expect(
          (await runConsolidation(malicious, scopes[2]!, opened.job.consolidationId)).state,
        ).toBe("failed");
        // A cite outside the frozen shared manifest keeps its typed refusal (issue 1758).
        expect((await shared.store.read(scopes[2]!, opened.job.consolidationId))!.reason).toBe(
          "consolidation-uncited-source",
        );
      }
      expect(provider.calls).toHaveLength(5);
      expect(await counts(database)).toBe("5/5/0");
      expect(
        await database.truth(
          "SELECT count(*) FROM clockgrove.actor_documents WHERE actor_id IS NULL AND privacy_class='public_scene' AND current_version=1",
        ),
      ).toBe("3");
      const documents = new PostgreSqlActorDocuments(client);
      const reader = (side: "a" | "b", categories: Parameters<typeof authorization>[1]) => {
        const auth = authorization(side, categories);
        return {
          ...auth,
          tenantId: decodeOpaqueId(auth.tenantId, "TenantId"),
          principalId: decodeOpaqueId(auth.principalId, "PrincipalId"),
        };
      };
      expect(
        (await documents.scopedSummaries(reader("a", ["public_scene"]), scope)).map(
          (row) => row.content,
        ),
      ).toEqual(
        Array(3).fill(
          "The keeper is a parent. [event:public-parent-one]\nThe child belongs to the household. [event:public-parent-two]",
        ),
      );
      expect(await documents.scopedSummaries(reader("b", ["public_scene"]), scope)).toEqual([]);
      expect(await rawJobs(reader("a", ["public_scene", "private_cognition"]))).toBe(3);
      expect(await rawJobs(reader("b", ["public_scene", "private_cognition"]))).toBe(0);
      expect(
        await rawJobs({
          ...reader("a", ["public_scene", "private_cognition"]),
          principalId: decodeOpaqueId("excluded-tenant-principal", "PrincipalId"),
        }),
      ).toBe(0);
      expect(await documents.scopedSummaries(reader("a", ["private_cognition"]), scope)).toEqual(
        [],
      );
      await database.truth(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
        VALUES ('${TENANT}','shared-context','principal-j-a','persona-shared');
        INSERT INTO clockgrove.conversation_sessions
        (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
        VALUES ('${TENANT}','shared-context','${WORLD}','${TIMELINE}','partition-j-a','space-j-a','${KEEPER}','cognitive')`);
      await withClientTransaction(
        client,
        { authorization: reader("a", ["public_scene"]) },
        async () => {
          const candidates = await documents.candidates(TENANT, "shared-context");
          expect(candidates.map((document) => document.scope).sort()).toEqual([
            "relationship",
            "space",
            "world",
          ]);
          const texts = await documents.contents(
            TENANT,
            candidates.map((document) => ({
              documentId: document.documentId,
              version: document.version,
            })),
          );
          let documentReads = 0;
          const read = async (source: ContextSource) => {
            if (source.source === "input") return "Tell me about this family.";
            if (source.source !== "document") throw new Error("unexpected message read");
            documentReads += 1;
            return texts.get(`${source.documentId}@${source.version}`)!;
          };
          const inputs = {
            sessionId: "shared-context",
            inputMessageId: "shared-question",
            inputRevision: 0,
            tokenBudget: 4096,
            documents: candidates,
            messages: [],
          };
          const assembled = await assembleContext(inputs, read);
          expect(
            assembled.entries
              .filter((entry) => entry.source === "document")
              .map((entry) => [entry.scope, entry.section, entry.trust])
              .sort(([left], [right]) => String(left).localeCompare(String(right))),
          ).toEqual([
            ["relationship", "untrusted", "untrusted"],
            ["space", "untrusted", "untrusted"],
            ["world", "untrusted", "untrusted"],
          ]);
          expect(
            (await assembleContext(recordedInputs({ ...inputs, entries: assembled.entries }), read))
              .manifestHash,
          ).toBe(assembled.manifestHash);
          documentReads = 0;
          const narrowed = await assembleContext(
            {
              ...inputs,
              excludedScopes: ["relationship", "space", "world"],
            },
            read,
          );
          expect(documentReads).toBe(0);
          expect(narrowed.entries.filter((entry) => entry.source === "document")).toEqual([]);
          expect(
            narrowed.entries
              .filter((entry) => entry.rule === "scope_policy")
              .map((entry) => entry.sourceId),
          ).toEqual(["relationship", "space", "world"]);
        },
      );
      await database.truth(`INSERT INTO clockgrove.timeline_partitions
        (tenant_id,world_id,timeline_id,partition_id,space_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','partition-other','space-other');
        INSERT INTO clockgrove.streams (tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','partition-other','space-other','stream-other')`);
      const publish = async (eventId: string, otherSpace: boolean, time: number, fact: string) => {
        const payload = { fact };
        const request = journalRequest("a", eventId, "public_scene", ["public_scene"], {
          eventId,
          payload,
        });
        if (otherSpace)
          request.route = {
            partitionId: "partition-other",
            spaceId: "space-other",
            streamId: "stream-other",
          };
        Object.assign(request.events[0]!, request.route, {
          payloadHash: hash(payload),
          simulationTime: String(time),
        });
        await run(new PostgreSqlJournal(client), request);
      };
      const advanceWorldSummary = async (slot: number, maxManifestItems: number) => {
        const worldScope: ConsolidationJobScope = {
          ...scopes[1]!,
          spaceId: "space-other",
        };
        const next = {
          ...shared,
          policy: { ...shared.policy, maxManifestItems },
          summarize: consolidationSummaryRoute(gateway, {
            tenantId: TENANT,
            worldId: WORLD,
            actorId: null,
            audience: { kind: "world", id: WORLD },
          }),
        };
        const opened = await openConsolidation(next, {
          scope: worldScope,
          simulationTime: DAY * slot,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        expect((await runConsolidation(next, worldScope, opened.job.consolidationId)).state).toBe(
          "committed",
        );
      };
      await publish("public-other-space", true, 31_000, "A traveler reports rain.");
      await advanceWorldSummary(1, 2);
      const sharedReader = reader("a", ["public_scene"]);
      expect(
        (await documents.scopedSummaries(sharedReader, scope))
          .map((row) => row.audience.kind)
          .sort(),
      ).toEqual(["family", "space"]);
      await database.truth(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,'space-other',principal_id,'member-other',persona_id,roles,grants,privacy_ceiling,committed_at
        FROM clockgrove.world_memberships WHERE membership_id='member-shared'`);
      const worldDocument = (await documents.scopedSummaries(sharedReader, scope)).find(
        (row) => row.audience.kind === "world",
      )!;
      expect(worldDocument.content).toBe("A traveler reports rain. [event:public-other-space]");
      await publish("public-new-local", false, 32_000, "The keeper reports sunshine.");
      await advanceWorldSummary(2, 1);
      for (const [name, decision] of [
        ["included", "included"],
        ["excluded", "excluded"],
        ["input", "included"],
        ["missing", "excluded"],
      ] as const) {
        const entries =
          name === "input"
            ? [{ source: "input", sourceId: "question", version: 1 }]
            : [
                {
                  source: "document",
                  sourceId:
                    name === "missing" ? "missing-shared-document" : worldDocument.documentId,
                  version: 2,
                  label: "summaries/consolidation.md",
                  decision,
                },
              ];
        await database.truth(`INSERT INTO clockgrove.agent_runs
          (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
          VALUES ('${TENANT}','history-${name}','${WORLD}','${TIMELINE}','partition-j-a','space-j-a','shared-context','${KEEPER}','principal-j-a','persona-shared','conversation_message','question-${name}','history-${name}','fixture','fixture',0,'history');
          INSERT INTO clockgrove.context_manifests
          (tenant_id,run_id,session_id,world_id,timeline_id,space_id,actor_id,input_message_id,input_revision,token_budget,tokens_used,manifest_hash,entries)
          VALUES ('${TENANT}','history-${name}','shared-context','${WORLD}','${TIMELINE}','space-j-a','${KEEPER}','question-${name}',0,4096,1,'${"a".repeat(64)}',${json(entries)})`);
      }
      const historical = () =>
        withClientTransaction(
          client,
          { authorization: reader("a", ["public_scene", "operator_evidence"]) },
          async () =>
            (await client.query("SELECT run_id FROM clockgrove.context_manifests ORDER BY run_id"))
              .rows,
        );
      expect(await historical()).toEqual([
        { run_id: "history-excluded" },
        { run_id: "history-included" },
        { run_id: "history-input" },
      ]);
      await database.truth(
        "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE membership_id='member-other'",
      );
      expect(await historical()).toEqual([{ run_id: "history-input" }]);
      expect(await rawJobs(reader("a", ["public_scene", "private_cognition"]))).toBe(4);
      await withClientTransaction(client, { authorization: sharedReader }, async () => {
        expect(
          [
            ...(await documents.contents(
              TENANT,
              [1, 2, 3].map((version) => ({
                documentId: worldDocument.documentId,
                version,
              })),
            )),
          ].sort(([left], [right]) => left.localeCompare(right)),
        ).toEqual([
          [
            `${worldDocument.documentId}@1`,
            "The keeper is a parent. [event:public-parent-one]\nThe child belongs to the household. [event:public-parent-two]",
          ],
          [
            `${worldDocument.documentId}@3`,
            "The keeper reports sunshine. [event:public-new-local]",
          ],
        ]);
      });
      await database.truth(
        `UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE tenant_id='${TENANT}'`,
      );
      expect(await documents.scopedSummaries(reader("a", ["public_scene"]), scope)).toEqual([]);
      expect(await rawJobs(reader("a", ["public_scene", "private_cognition"]))).toBe(0);
      const system = {
        ...reader("a", ["public_scene", "private_cognition"]),
        principalId: decodeOpaqueId(`system:world:${WORLD}`, "PrincipalId"),
      };
      expect(await rawJobs(system)).toBe(5);
      expect(
        (await shared.store.read(
          scopes[0]!,
          (
            await withClientTransaction(
              client,
              { authorization: system },
              async () =>
                (
                  await client.query(
                    "SELECT consolidation_id FROM clockgrove.consolidation_jobs WHERE audience_kind='space' AND state='committed'",
                  )
                ).rows[0] as { consolidation_id: string },
            )
          ).consolidation_id,
        ))!.state,
      ).toBe("committed");
      const families = Array.from({ length: 16 }, (_, i) => `family-${String(i).padStart(2, "0")}`);
      await database.truth(`INSERT INTO clockgrove.consolidation_jobs
        (tenant_id,world_id,timeline_id,space_id,actor_id,audience_kind,audience_id,consolidation_id,slot,simulation_time,policy_version,reserved_microusd,state,reason,principal_id)
        SELECT '${TENANT}','${WORLD}','${TIMELINE}','space-j-a',NULL,'family','family-'||lpad(i::text,2,'0'),
          'consolidation:'||repeat(md5(i::text),2),0,0,'fixture',0,'skipped','daily-budget-exhausted','system:world:${WORLD}' FROM generate_series(0,15) i`);
      const store = new PostgreSqlConsolidationStore(client);
      const eligible = {
        ...scope,
        actorId: null,
        audience: { kind: "family" as const, id: "fixture.child" },
      };
      const perceivers = [
        ...families,
        ...families.map((actor) => `empty-${actor}`),
        "family-16",
        eligible.audience.id,
      ];
      expect(await store.dueFamilies(scope, [...families, eligible.audience.id], 0)).toEqual([
        eligible.audience.id,
      ]);
      const recoveryId = `consolidation:${"d".repeat(64)}`;
      await database.truth(`INSERT INTO clockgrove.consolidation_jobs
        (tenant_id,world_id,timeline_id,space_id,actor_id,audience_kind,audience_id,consolidation_id,slot,simulation_time,policy_version,reserved_microusd,state,principal_id,updated_at)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','space-j-a',NULL,'family','family-16','${recoveryId}',0,0,'${shared.policy.policyVersion}',0,'requested','system:world:${WORLD}',now()-interval '16 minutes')`);
      const recoveryScope: ConsolidationJobScope = {
        ...scope,
        actorId: null,
        audience: { kind: "family", id: "family-16" },
      };
      expect(await store.dueFamilies(scope, ["family-16", eligible.audience.id], 0)).toEqual([
        eligible.audience.id,
        "family-16",
      ]);
      expect(await store.dueFamilies(scope, perceivers, 0)).toEqual([
        eligible.audience.id,
        "family-16",
      ]);
      expect(await store.dueShared(eligible, 0)).toBe(true);
      expect((await openConsolidation(shared, { scope: eligible, simulationTime: 0 })).status).toBe(
        "opened",
      );
      expect(await store.dueFamilies(scope, perceivers, 0)).toEqual(["family-16"]);
      expect(await store.dueShared(recoveryScope, 0)).toBe(recoveryId);
      expect(await store.dueShared(recoveryScope, 0)).toBe(false);
      expect(await store.dueFamilies(scope, perceivers, 0)).toEqual([]);
      expect((await runConsolidation(shared, recoveryScope, recoveryId)).state).toBe("committed");
      // Bypass the application's manifest builder. SQL must reject an uncited private model input.
      for (const [offset, eventId, payload] of [
        [1, "episode-event-1", episode(1, 1000)],
        [2, "relationship-private", secret],
        [3, "relationship-cognition", privateRelationship],
        [4, "shared-whisper", whisper],
      ] as const) {
        const opened = await openConsolidation(shared, {
          scope: scopes[0]!,
          simulationTime: DAY * offset,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        const frozen = {
          schemaVersion: 1 as const,
          consolidationId: opened.job.consolidationId,
          worldId: WORLD,
          timelineId: TIMELINE,
          actorId: null,
          audience: { kind: "space" as const, id: "space-j-a" },
          slot: offset,
          policyVersion: shared.policy.policyVersion,
          beliefPolicyVersion: shared.beliefPolicy.policyVersion,
          modelVersion: shared.policy.modelAlias,
          items: [],
          publicSources: [
            {
              eventId: "public-parent-one",
              payloadHash: hash({ actor: KEEPER, fact: "The keeper is a parent." }),
              simulationTime: 20_000,
            },
            {
              eventId,
              payloadHash: hash(payload),
              simulationTime: eventId === "shared-whisper" ? 20_500 : 1000,
            },
          ],
        };
        await store.manifest(opened.job, frozen, hash(frozen));
        let job = (await store.read(scopes[0]!, opened.job.consolidationId))!;
        await store.decide(job, 0, [], hash([]), { sentences: [proposal.sentences[0]!] });
        job = (await store.read(scopes[0]!, opened.job.consolidationId))!;
        await expect(store.commit(job, [], [])).rejects.toMatchObject({ code: "CG023" });
        expect((await store.read(scopes[0]!, job.consolidationId))!.state).toBe("decided");
        await store.fail(job, "commit", "consolidation-manifest-changed");
      }
      expect(await database.truth("SELECT count(*) FROM clockgrove.actor_document_versions")).toBe(
        "5",
      );
    } finally {
      await database.close();
    }
  });

  it(CONSOLIDATION_CASE, async () => {
    const corpus = JSON.parse(
      readFileSync(
        new URL("../../../tests/evals/consolidation/corpus/corpus.json", import.meta.url),
        "utf8",
      ),
    ) as {
      id: string;
      sources: { eventId: string; episodeId: string; sourceEventType: string; reason: string }[];
      expected: { text: string; cites: string[] }[];
      providerReply: { sentences: { text: string; cites: string[] }[] };
      contradictions: string[][];
    };
    const { database, ports } = await world([]);
    try {
      // Two incompatible reports about the same time remain testimony, never physical truth.
      const sources = corpus.sources.map((source, index) => ({
        ...episode(index + 4, 3500),
        episodeId: source.episodeId,
        label: "hearsay",
        provenance: {
          ...episode(index + 4, 3500).provenance,
          acquisition: "testimony",
          epistemic: "hearsay",
        },
        sourceEventType: source.sourceEventType,
        salience: { ...episode(index + 4, 3500).salience, reason: source.reason },
      }));
      for (const [index, payload] of sources.entries()) {
        await database.truth(`INSERT INTO clockgrove.cognitive_events
          (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,
           simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
          VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}',${index + 5},'${corpus.sources[index]!.eventId}',
          'EpisodeRecorded',2,3500,'private_cognition',${json(payload)},'${hash(payload)}',
          'system:world:${WORLD}','command-seed','authority-seed')`);
      }
      const alias = productionAliases("consolidation.summary", "unused")[0]!;
      const provider = new ScriptedModelProvider({
        [alias.routes[0]!.id]: [
          {
            kind: "reply",
            chunks: [JSON.stringify(corpus.providerReply)],
            inputTokens: 100,
            outputTokens: 100,
          },
        ],
      });
      const gateway = createModelGateway({
        aliases: [{ ...alias, routes: [alias.routes[0]!] }],
        adapters: { "vercel-ai-gateway": provider },
        budget: new InMemoryModelBudget(() => 1_000_000),
        accounting: { record: () => undefined },
      });
      const generated = {
        ...ports,
        decider: undefined,
        summarize: consolidationSummaryRoute(gateway, {
          tenantId: TENANT,
          worldId: WORLD,
          actorId: KEEPER,
        }),
      };
      const id = await openJob(generated, 4000);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      const job = (await ports.store.read(scope, id))!;
      const evidence = JSON.parse(
        await database.truth(
          "SELECT summary_evidence::text FROM clockgrove.actor_document_versions",
        ),
      ) as { sentences: { text: string; cites: string[] }[] };
      const observation = { id: corpus.id, consolidationId: id, sentences: evidence.sentences };
      // Export actual adopted evidence before scoring so regressions still produce a failed report.
      if (process.env.CLOCKGROVE_CONSOLIDATION_OBSERVATIONS)
        writeFileSync(
          process.env.CLOCKGROVE_CONSOLIDATION_OBSERVATIONS,
          JSON.stringify(observation),
        );
      expect(evidence.sentences).toEqual(corpus.expected);
      expect(scoreConsolidation(corpus, observation)).toMatchObject({
        faithfulness: 1,
        citationCoverage: 1,
        passed: true,
      });
      // Each side is independently necessary, including a summary that cites both but drops a claim.
      for (const index of [0, 1]) {
        const sentences = evidence.sentences.filter((_, position) => position !== index);
        expect(scoreConsolidation(corpus, { sentences })).toMatchObject({
          faithfulness: 0.5,
          citationCoverage: 0.5,
          passed: false,
        });
        expect(
          scoreConsolidation(corpus, {
            sentences: [{ ...sentences[0], cites: corpus.contradictions[0] }],
          }).passed,
        ).toBe(false);
      }
      for (const sentences of [
        evidence.sentences.map((sentence) => ({ ...sentence, cites: [] })),
        evidence.sentences.map((sentence) => ({ ...sentence, cites: ["episode-event-1"] })),
        [{ text: "Both witnesses agreed the dish was full.", cites: corpus.contradictions[0] }],
      ])
        expect(scoreConsolidation(corpus, { sentences }).passed).toBe(false);
      expect(JSON.stringify(provider.calls[0])).toContain("testimony.dish-full");
      expect(JSON.stringify(provider.calls[0])).toContain("testimony.dish-empty");
      const stored = await ports.store.payloads(
        scope,
        job.manifest!.items.map((item) => item.eventId),
      );
      expect(
        replayConsolidation(job, stored, ports.beliefPolicy, await ports.store.committedEvents(job))
          .matches,
      ).toBe(true);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      expect(provider.calls).toHaveLength(1);
    } finally {
      await database.close();
    }
  }, 60_000);

  it("prepares and revises private field guides with cited bounded advice and recorded replay", async () => {
    const { database, ports } = await world();
    const KEEPER = "fixture.companion";
    const scope = {
      tenantId: TENANT,
      worldId: WORLD,
      timelineId: TIMELINE,
      spaceId: "space-j-a",
      actorId: KEEPER,
    };
    const openJob = async (ports: ConsolidationPorts, simulationTime: number) => {
      const opened = await openConsolidation(ports, { scope, simulationTime });
      if (opened.status !== "opened") throw new Error(`expected opened, got ${opened.status}`);
      return opened.job.consolidationId;
    };
    try {
      const shelterProposition = {
        subject: "fixture.porch",
        relation: "shelters" as const,
        object: KEEPER,
      };
      const shelterBeliefId = beliefIdOf(WORLD, KEEPER, shelterProposition);
      const shelterBeliefEvent = beliefRevisionId(shelterBeliefId, TIMELINE, 1);
      const shelterEpisode = {
        ...episode(4, 3500),
        sourceEventType: "shelter.dry-in-rain",
        participants: [KEEPER, "fixture.porch"],
      };
      const shelterBelief = {
        ...belief,
        beliefId: shelterBeliefId,
        proposition: shelterProposition,
        episodeId: "episode-4",
        simulationTime: 3600,
        provenance: {
          ...provenance([{ kind: "event", id: "rain-observed", revision: 1 }]),
          ownerActorId: KEEPER,
        },
      };
      const addEpisode = async (eventId: string, input: ReturnType<typeof episode>) => {
        const payload = { ...input, provenance: { ...input.provenance, ownerActorId: KEEPER } };
        await database.truth(`INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
          SELECT '${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}',coalesce(max(actor_sequence),0)+1,'${eventId}','EpisodeRecorded',2,${payload.simulationTime},'private_cognition',${json(payload)},'${hash(payload)}','system:world:${WORLD}','command-seed','authority-seed' FROM clockgrove.cognitive_events WHERE tenant_id='${TENANT}' AND actor_id='${KEEPER}'`);
      };
      await addEpisode("rain-observed", shelterEpisode);
      await database.truth(`INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
        SELECT '${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}',max(actor_sequence)+1,'${shelterBeliefEvent}','BeliefRevised',2,3600,'private_cognition',${json(shelterBelief)},'${hash(shelterBelief)}','system:world:${WORLD}','command-seed','authority-seed' FROM clockgrove.cognitive_events WHERE tenant_id='${TENANT}' AND actor_id='${KEEPER}';
        INSERT INTO clockgrove.actor_beliefs (tenant_id,world_id,timeline_id,actor_id,belief_id,revision,revision_event_id,confidence,status,payload,principal_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}','${shelterBeliefId}',1,'${shelterBeliefEvent}',7500,'active',${json(shelterBelief)},'system:world:${WORLD}');`);
      const proposal = {
        guide: {
          title: "Where to shelter in rain",
          audience: { kind: "actor" as const, actorId: KEEPER },
          changes: { what: "First edition", why: "Recent episodes and beliefs" },
        },
        sentences: [
          {
            text: "Shelter on the porch.",
            cites: ["rain-observed", shelterBeliefEvent],
            confidence: 7500,
            limits: "Only in light rain",
          },
        ],
      };
      const second = {
        ...proposal,
        guide: {
          ...proposal.guide,
          changes: {
            what: "Avoid the flooded porch",
            why: "A later episode contradicted shelter safety",
          },
        },
        sentences: [
          {
            text: "Avoid the porch in heavy rain.",
            cites: ["rain-contradiction"],
            confidence: 8000,
            limits: "During heavy rain",
          },
        ],
      };
      const alias = productionAliases("consolidation.summary", "unused")[0]!;
      const provider = new ScriptedModelProvider({
        [alias.routes[0]!.id]: [
          {
            kind: "reply",
            chunks: [JSON.stringify(proposal)],
            inputTokens: 100,
            outputTokens: 100,
          },
          { kind: "reply", chunks: [JSON.stringify(second)], inputTokens: 100, outputTokens: 100 },
        ],
      });
      const gateway = createModelGateway({
        aliases: [{ ...alias, routes: [alias.routes[0]!] }],
        adapters: { "vercel-ai-gateway": provider },
        budget: new InMemoryModelBudget(() => 1_000_000),
        accounting: { record: () => undefined },
      });
      const generated = {
        ...ports,
        decider: undefined,
        summarize: consolidationSummaryRoute(gateway, {
          tenantId: TENANT,
          worldId: WORLD,
          actorId: KEEPER,
        }),
      };
      const id = await openJob(generated, 4000);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      expect(
        await database.truth("SELECT kind||'/'||current_version FROM clockgrove.actor_documents"),
      ).toBe("field-guide/1");
      const first = await database.truth("SELECT content FROM clockgrove.actor_document_versions");
      expect(first).toBe(
        `# Where to shelter in rain\nAuthor: ${KEEPER}\nAudience: actor:${KEEPER}\nChanged: First edition\nWhy: Recent episodes and beliefs\nShelter on the porch. [event:rain-observed] [event:${shelterBeliefEvent}] Confidence: 7500/10000; limits: Only in light rain`,
      );
      const job = (await ports.store.read(scope, id))!;
      const stored = await ports.store.payloads(scope, [
        ...job.manifest!.items.map((item) => item.eventId),
        ...(job.manifest!.maintenance?.sources.map((item) => item.eventId) ?? []),
      ]);
      expect(
        replayConsolidation(job, stored, ports.beliefPolicy, await ports.store.committedEvents(job))
          .matches,
      ).toBe(true);
      await runConsolidation(generated, scope, id);
      expect(provider.calls).toHaveLength(1);
      for (const principalId of ["principal-j-a", "principal-j-b"]) {
        await withClientTransaction(
          database.clients[0]!,
          {
            authorization: {
              ...authorization("a", ["private_cognition"]),
              tenantId: decodeOpaqueId(TENANT, "TenantId"),
              principalId: decodeOpaqueId(principalId, "PrincipalId"),
            },
          },
          async () => {
            expect(
              (
                await database.clients[0]!.query(
                  "SELECT document_id FROM clockgrove.actor_documents",
                )
              ).rows,
            ).toEqual([]);
            expect(
              (
                await database.clients[0]!.query(
                  "SELECT content FROM clockgrove.actor_document_versions",
                )
              ).rows,
            ).toEqual([]);
            expect(
              (
                await database.clients[0]!.query(
                  "SELECT summary FROM clockgrove.consolidation_jobs",
                )
              ).rows,
            ).toEqual([]);
          },
        );
      }
      await addEpisode("rain-contradiction", {
        ...episode(5, DAY + 3000),
        sourceEventType: "shelter.flooded-in-rain",
        participants: [KEEPER, "fixture.porch"],
      });
      const revision = generated;
      const id2 = await openJob(revision, DAY + 4000);
      expect((await runConsolidation(revision, scope, id2)).state).toBe("committed");
      expect(await database.truth("SELECT current_version FROM clockgrove.actor_documents")).toBe(
        "2",
      );
      expect(
        await database.truth(
          "SELECT content FROM clockgrove.actor_document_versions WHERE version=1",
        ),
      ).toBe(first);
      expect(
        await database.truth(
          "SELECT summary_evidence->'guide'->'changes'->>'why' FROM clockgrove.actor_document_versions WHERE version=2",
        ),
      ).toBe("A later episode contradicted shelter safety");
      await runConsolidation(revision, scope, id2);
      expect(provider.calls).toHaveLength(2);
      const guideId = await database.truth("SELECT document_id FROM clockgrove.actor_documents");
      await database.truth(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
        VALUES ('${TENANT}','guide-history','principal-j-a','persona-guide-reader');
        INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
        VALUES ('${TENANT}','guide-history','${WORLD}','${TIMELINE}','partition-j-a','space-j-a','${KEEPER}','cognitive');
        INSERT INTO clockgrove.agent_runs
          (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
          SELECT '${TENANT}',name,'${WORLD}','${TIMELINE}','partition-j-a','space-j-a','guide-history','${KEEPER}','principal-j-a','persona-guide-reader','conversation_message',name,name,'fixture','fixture',0,'history'
          FROM unnest(ARRAY['included','excluded','input']) name;
        INSERT INTO clockgrove.context_manifests
          (tenant_id,run_id,session_id,world_id,timeline_id,space_id,actor_id,input_message_id,input_revision,token_budget,tokens_used,manifest_hash,entries)
          SELECT '${TENANT}',name,'guide-history','${WORLD}','${TIMELINE}','space-j-a','${KEEPER}',name,0,4096,1,'${"a".repeat(64)}',
            CASE WHEN name='input' THEN '[{"source":"input","sourceId":"question","version":1}]'::jsonb
              ELSE jsonb_build_array(jsonb_build_object('source','document','sourceId','${guideId}'::text,'version',1,'decision',name),jsonb_build_object('source','document','sourceId','${guideId}'::text,'version',2,'decision',name)) END
          FROM unnest(ARRAY['included','excluded','input']) name`);
      await withClientTransaction(
        database.clients[0]!,
        {
          authorization: {
            ...authorization("a", ["private_cognition", "conversation", "public_scene"]),
            tenantId: decodeOpaqueId(TENANT, "TenantId"),
            principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
          },
        },
        async () => {
          expect(
            (
              await database.clients[0]!.query(
                "SELECT run_id FROM clockgrove.context_manifests WHERE session_id='guide-history' ORDER BY run_id",
              )
            ).rows,
          ).toEqual([{ run_id: "input" }]);
        },
      );
      for (const malformed of [
        { ...second, sentences: [{ ...second.sentences[0]!, cites: [] }] },
        {
          ...second,
          guide: {
            ...second.guide,
            audience: { kind: "actor" as const, actorId: "another-actor" },
          },
        },
      ]) {
        expect(() => citedSummaryContent(malformed, job.manifest!)).toThrow();
        const badPorts = { ...ports, decider: undefined, summarize: async () => malformed };
        const badId = await openJob(
          badPorts,
          (malformed.sentences[0]!.cites.length === 0 ? 2 : 3) * DAY + 4000,
        );
        expect((await runConsolidation(badPorts, scope, badId)).state).toBe("failed");
        expect(await database.truth("SELECT current_version FROM clockgrove.actor_documents")).toBe(
          "2",
        );
      }
    } finally {
      await database.close();
    }
  }, 60_000);

  it("generates and atomically adopts recorded cited model summaries, checked one claim per entry by the model, without calling the model on replay", async () => {
    const ONE_CLAIM: ScriptedDecisionStep = {
      kind: "answer",
      answer: { type: "choice", label: "one-claim", confidence: 0.9 },
    };
    const SEVERAL_CLAIMS: ScriptedDecisionStep = {
      kind: "answer",
      answer: { type: "choice", label: "several-claims", confidence: 0.9 },
    };
    const entries = [
      "Stevie ate at the bowl around 3 p.m. and left.",
      'Mara said "Stop!" and ran.',
      "Dr. Fox arrived.",
    ];
    const proposal = {
      sentences: [
        { text: entries[0]!, cites: ["episode-event-1"] },
        { text: entries[1]!, cites: ["episode-event-2"] },
        { text: entries[2]!, cites: ["episode-event-3"] },
      ],
    };
    /** Job rows a member of the keeper's space admitting private cognition can see. */
    async function readerJobs(database: JournalDatabase) {
      await database.truth(`INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','space-j-a','principal-j-a','member-claim-reader','persona-claim-reader','{}','{}','{"version":1,"allowedCategories":["public_scene","private_cognition"]}',now())`);
      return withClientTransaction(
        database.clients[0]!,
        {
          authorization: {
            ...authorization("a", ["public_scene", "private_cognition"]),
            tenantId: decodeOpaqueId(TENANT, "TenantId"),
            principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
          },
        },
        async () =>
          (
            await database.clients[0]!.query(
              "SELECT claim_checks FROM clockgrove.consolidation_jobs",
            )
          ).rows.length,
      );
    }
    /** Runs one job through the scripted consolidation route with `script` as the claim decider. */
    async function summarized(
      script: readonly ScriptedDecisionStep[],
      check: (run: {
        database: JournalDatabase;
        ports: ConsolidationPorts;
        generated: ConsolidationPorts;
        decider: ScriptedDecider;
        provider: ScriptedModelProvider;
        id: string;
        state: string;
        recorded: readonly string[];
      }) => Promise<void>,
      options: {
        withoutDecider?: boolean;
        reply?: object;
        kind?: "summary" | "field-guide";
        maxDecisions?: number;
      } = {},
    ) {
      const recorded: string[] = [];
      const {
        database,
        ports: world_,
        decider,
      } = await world(script, undefined, async (request) => {
        recorded.push(request.callId);
      });
      const base =
        options.maxDecisions === undefined
          ? world_
          : { ...world_, policy: { ...world_.policy, maxDecisions: options.maxDecisions } };
      const ports = options.withoutDecider ? { ...base, decider: undefined } : base;
      try {
        const alias = productionAliases("consolidation.summary", "unused")[0]!;
        const provider = new ScriptedModelProvider({
          [alias.routes[0]!.id]: [
            {
              kind: "reply",
              chunks: [JSON.stringify(options.reply ?? proposal)],
              inputTokens: 100,
              outputTokens: 100,
            },
          ],
        });
        const gateway = createModelGateway({
          aliases: [{ ...alias, routes: [alias.routes[0]!] }],
          adapters: { "vercel-ai-gateway": provider },
          budget: new InMemoryModelBudget(() => 1_000_000),
          accounting: { record: () => undefined },
        });
        const generated: ConsolidationPorts = {
          ...ports,
          summarize: consolidationSummaryRoute(
            gateway,
            { tenantId: TENANT, worldId: WORLD, actorId: KEEPER },
            options.kind ?? "summary",
          ),
        };
        const id = await openJob(generated, 4000);
        const { state } = await runConsolidation(generated, scope, id);
        await check({ database, ports, generated, decider, provider, id, state, recorded });
      } finally {
        await database.close();
      }
    }
    await summarized(
      [SUPPORTS, SUPPORTS, ONE_CLAIM, ONE_CLAIM, ONE_CLAIM],
      async ({ database, ports, generated, decider, provider, id, state }) => {
        expect(state).toBe("committed");
        const job = (await ports.store.read(scope, id))!;
        expect(job.summary).toEqual(proposal);
        expect(job.claimChecks).toMatchObject(
          entries.map((text, index) => ({
            pointId: "consolidation-single-claim",
            callId: `${id}:claim:${index}`,
            index,
            text,
            status: "picked",
            answer: "one-claim",
            applied: "one-claim",
          })),
        );
        expect(decider.calls).toHaveLength(5);
        expect(
          await database.truth(
            "SELECT kind || '/' || current_version FROM clockgrove.actor_documents",
          ),
        ).toBe("summary/1");
        expect(
          await database.truth("SELECT summary_withheld FROM clockgrove.actor_document_versions"),
        ).toBe("f");
        expect(await database.truth("SELECT content FROM clockgrove.actor_document_versions")).toBe(
          'Stevie ate at the bowl around 3 p.m. and left. [event:episode-event-1]\nMara said "Stop!" and ran. [event:episode-event-2]\nDr. Fox arrived. [event:episode-event-3]',
        );
        const stored = await ports.store.payloads(scope, [
          ...job.manifest!.items.map((item) => item.eventId),
          ...(job.manifest!.maintenance?.sources.map((item) => item.eventId) ?? []),
        ]);
        expect(
          replayConsolidation(
            job,
            stored,
            ports.beliefPolicy,
            await ports.store.committedEvents(job),
          ).matches,
        ).toBe(true);
        expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
        expect(provider.calls).toHaveLength(1);
        expect(decider.calls).toHaveLength(5);
        const manifest = job.manifest!;
        expect(() => citedSummaryContent(proposal, manifest)).not.toThrow();
        for (const sentence of [
          { text: "", cites: ["episode-event-1"] },
          { text: "Stevie ate\nand left.", cites: ["episode-event-1"] },
          { text: "Stevie ate [at the bowl].", cites: ["episode-event-1"] },
          { text: "Dr. Fox arrived.", cites: ["foreign-private-event"] },
        ])
          expect(() => citedSummaryContent({ sentences: [sentence] }, manifest)).toThrow(
            expect.objectContaining({ code: "consolidation-uncited-source" }),
          );
      },
    );
    await summarized(
      [SUPPORTS, SUPPORTS, ONE_CLAIM, SEVERAL_CLAIMS, ONE_CLAIM],
      async ({ database, ports, id, state }) => {
        expect(state).toBe("failed");
        const job = (await ports.store.read(scope, id))!;
        expect(job.reason).toBe("consolidation-compound-claim");
        expect(job.claimChecks?.map((check) => check.applied)).toEqual([
          "one-claim",
          "several-claims",
          "one-claim",
        ]);
        expect(
          await database.truth("SELECT count(*) FROM clockgrove.actor_document_versions"),
        ).toBe("0");
        // A refused summary's job stays readable to an eligible private-cognition reader.
        expect(await readerJobs(database)).toBe(1);
      },
    );
    // A failed call (a route fault, then an exhausted script) and no decision model at all each
    // leave the entry to the exact checks alone.
    for (const [script, withoutDecider, statuses] of [
      [[SUPPORTS, SUPPORTS, { kind: "http", status: 503 }], false, ["failed", "failed", "failed"]],
      [[SUPPORTS, SUPPORTS], true, ["cant-tell", "cant-tell", "cant-tell"]],
    ] as const)
      await summarized(
        script,
        async ({ database, ports, id, state }) => {
          expect(state).toBe("committed");
          const job = (await ports.store.read(scope, id))!;
          expect(
            job.claimChecks?.map((check) => [check.text, check.status, check.applied]),
          ).toEqual(entries.map((text, index) => [text, statuses[index], null]));
          expect(
            await database.truth("SELECT content FROM clockgrove.actor_document_versions"),
          ).toBe(
            'Stevie ate at the bowl around 3 p.m. and left. [event:episode-event-1]\nMara said "Stop!" and ran. [event:episode-event-2]\nDr. Fox arrived. [event:episode-event-3]',
          );
        },
        { withoutDecider },
      );
    // Acceptance 3 through the job: a malformed entry or a cite outside the frozen manifest
    // refuses the generated proposal as consolidation-uncited-source, before any claim pick.
    for (const bad of [
      { text: "Stevie ate [at the bowl].", cites: ["episode-event-1"] },
      { text: "Dr. Fox arrived.", cites: ["foreign-private-event"] },
    ])
      await summarized(
        [SUPPORTS, SUPPORTS, ONE_CLAIM, ONE_CLAIM, ONE_CLAIM],
        async ({ database, ports, decider, id, state }) => {
          expect(state).toBe("failed");
          const job = (await ports.store.read(scope, id))!;
          expect([job.failedStep, job.reason]).toEqual(["decide", "consolidation-uncited-source"]);
          expect(job.claimChecks).toBeNull();
          expect(decider.calls).toHaveLength(2);
          expect(
            await database.truth("SELECT count(*) FROM clockgrove.actor_document_versions"),
          ).toBe("0");
        },
        { reply: { sentences: [...proposal.sentences, bad] } },
      );
    // The claim picks share the decision allocation with the evidence picks: with three picks
    // allowed, two evidence picks leave one claim pick and the rest rest on the exact checks.
    await summarized(
      [SUPPORTS, SUPPORTS, ONE_CLAIM, SEVERAL_CLAIMS, SEVERAL_CLAIMS],
      async ({ ports, decider, id, state }) => {
        expect(state).toBe("committed");
        const job = (await ports.store.read(scope, id))!;
        expect(job.claimChecks?.map((check) => [check.status, check.applied, check.cause])).toEqual(
          [
            ["picked", "one-claim", "one-claim"],
            ["cant-tell", null, "decision-budget-spent"],
            ["cant-tell", null, "decision-budget-spent"],
          ],
        );
        expect(decider.calls).toHaveLength(3);
      },
      { maxDecisions: 3 },
    );
    // A refused field guide keeps its read restriction on the failed job, and its draft text is
    // never written to the decision evidence that model-call search shows.
    const guideReply = {
      guide: {
        title: "Visiting the bowl",
        audience: { kind: "actor", actorId: KEEPER },
        changes: { what: "First edition", why: "Recent episodes" },
      },
      sentences: proposal.sentences.map((sentence) => ({
        ...sentence,
        confidence: 7500,
        limits: "Only in the afternoon",
      })),
    };
    await summarized(
      [SUPPORTS, SUPPORTS, ONE_CLAIM, SEVERAL_CLAIMS, ONE_CLAIM],
      async ({ database, ports, id, state, recorded }) => {
        expect(state).toBe("failed");
        const job = (await ports.store.read(scope, id))!;
        expect([job.reason, job.summary]).toEqual(["consolidation-compound-claim", null]);
        expect(job.claimChecks?.map((check) => [check.guide, check.applied])).toEqual([
          [true, "one-claim"],
          [true, "several-claims"],
          [true, "one-claim"],
        ]);
        expect(recorded).toEqual(
          [`${id}:0`, `${id}:1`].map((callId) => expect.stringContaining(callId)),
        );
        // The same eligible reader cannot see the refused guide's job.
        expect(await readerJobs(database)).toBe(0);
      },
      { reply: guideReply, kind: "field-guide" },
    );
  }, 120_000);

  it("withdraws deleted-input summaries immediately and rebuilds every head through recoverable jobs", async () => {
    const { database, ports } = await world();
    try {
      await seedIngestedSources(database);
      let calls = 0;
      const generated: ConsolidationPorts = {
        ...ports,
        decider: undefined,
        summarize: async ({ sources }) => {
          calls++;
          const ids = [...sources.keys()];
          if (calls > 1) expect(ids).toEqual(["episode-event-3", "episode-event-2"]);
          return {
            sentences: [
              {
                text: calls === 1 ? "The keeper ate a snack." : "The keeper ate another snack.",
                cites: [calls === 1 ? "episode-event-1" : "episode-event-2"],
              },
            ],
          };
        },
      };
      const id = await openJob(generated, 4000);
      expect((await runConsolidation(generated, scope, id)).state).toBe("committed");
      const documents = new PostgreSqlActorDocuments(database.clients[0]!);
      const system = {
        ...authorization("a", ["private_cognition", "public_scene"]),
        tenantId: decodeOpaqueId(TENANT, "TenantId"),
        principalId: decodeOpaqueId(`system:world:${WORLD}`, "PrincipalId"),
      };
      expect(
        (
          await documents.summarize(system, {
            ...scope,
            principalId: system.principalId,
            changeSetId: "other-summary",
            consolidationId: id,
            path: "summaries/other.md",
            proposal: {
              sentences: [{ text: "The keeper ate a snack.", cites: ["episode-event-1"] }],
            },
          })
        ).status,
      ).toBe("committed");
      const unrelated = episode(4, 3500);
      await database.truth(`INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
        SELECT '${TENANT}','${WORLD}','${TIMELINE}','${KEEPER}',max(actor_sequence)+1,'episode-unrelated','EpisodeRecorded',2,3500,'private_cognition',${json(unrelated)},'${hash(unrelated)}','system:world:${WORLD}','command-seed','authority-seed'
        FROM clockgrove.cognitive_events WHERE tenant_id='${TENANT}' AND actor_id='${KEEPER}'`);
      await database.truth(`INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','space-j-a','principal-j-a','member-summary-reader','persona-summary-reader','{}',ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene","private_cognition"]}',now());`);
      const reader = {
        ...authorization("a", ["private_cognition", "public_scene"]),
        tenantId: decodeOpaqueId(TENANT, "TenantId"),
        principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
      };
      const documentId = await database.truth(
        "SELECT document_id FROM clockgrove.actor_documents WHERE path='summaries/consolidation.md'",
      );
      await database.truth(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
        VALUES ('${TENANT}','summary-history','principal-j-a','persona-summary-reader');
        INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
        VALUES ('${TENANT}','summary-history','${WORLD}','${TIMELINE}','partition-j-a','space-j-a','${KEEPER}','cognitive');
        INSERT INTO clockgrove.agent_runs
          (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
          SELECT '${TENANT}',name,'${WORLD}','${TIMELINE}','partition-j-a','space-j-a','summary-history','${KEEPER}','principal-j-a','persona-summary-reader','conversation_message',name,name,'fixture','fixture',0,'history'
          FROM unnest(ARRAY['included','excluded','input']) name;
        INSERT INTO clockgrove.context_manifests
          (tenant_id,run_id,session_id,world_id,timeline_id,space_id,actor_id,input_message_id,input_revision,token_budget,tokens_used,manifest_hash,entries)
          SELECT '${TENANT}',name,'summary-history','${WORLD}','${TIMELINE}','space-j-a','${KEEPER}',name,0,4096,1,'${"a".repeat(64)}',
            jsonb_build_array(CASE WHEN name='input' THEN '{"source":"input","sourceId":"question","version":1}'::jsonb
              ELSE jsonb_build_object('source','document','sourceId','${documentId}'::text,'version',1,'decision',name) END)
          FROM unnest(ARRAY['included','excluded','input']) name`);
      const evidence = (principal: typeof reader) =>
        withClientTransaction(
          database.clients[0]!,
          {
            authorization: {
              ...principal,
              privacyCeiling: decodePrivacyCeiling({
                version: 1,
                allowedCategories: [
                  "private_cognition",
                  "public_scene",
                  principal === system ? "operator_evidence" : "conversation",
                ],
              }),
            },
          },
          async () =>
            (
              await database.clients[0]!.query(
                `SELECT EXISTS(SELECT 1 FROM clockgrove.consolidation_jobs WHERE consolidation_id=$1 AND summary IS NOT NULL) AS recorded,
              ARRAY(SELECT run_id FROM clockgrove.context_manifests WHERE session_id='summary-history' ORDER BY run_id) AS manifests`,
                [id],
              )
            ).rows[0],
        );
      const allEvidence = { recorded: true, manifests: ["excluded", "included", "input"] };
      const withdrawn = { recorded: false, manifests: ["input"] };
      expect(await evidence(reader)).toEqual(allEvidence);
      const readerSummaries = () =>
        withClientTransaction(
          database.clients[0]!,
          { authorization: reader },
          async () =>
            (
              await database.clients[0]!.query(
                "SELECT content FROM clockgrove.actor_document_versions WHERE summary_evidence IS NOT NULL ORDER BY document_id,version",
              )
            ).rows,
        );
      expect(await readerSummaries()).toEqual([
        { content: "The keeper ate a snack. [event:episode-event-1]" },
        { content: "The keeper ate a snack. [event:episode-event-1]" },
      ]);
      const remove = async (n: number) =>
        database.truth(`INSERT INTO clockgrove.ingestion_deletions (tenant_id,world_id,timeline_id,request_id,principal_id,privacy_class,command_id,authority_decision_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','ingestion:'||repeat('${n}',64),'principal-j-a','private_cognition','command-seed','authority-seed');`);
      await remove(1);
      expect(await readerSummaries()).toEqual([]);
      expect(await evidence(reader)).toEqual(withdrawn);
      expect(await evidence(system)).toEqual(allEvidence);
      const blockerId = `consolidation:${"e".repeat(64)}`;
      await database.truth(`INSERT INTO clockgrove.consolidation_jobs
        (tenant_id,world_id,timeline_id,space_id,actor_id,consolidation_id,slot,simulation_time,policy_version,reserved_microusd,state,principal_id,updated_at)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','space-j-a','${KEEPER}','${blockerId}',1,4000,'${ports.policy.policyVersion}',0,'requested','system:world:${WORLD}',now()-interval '16 minutes')`);
      const states = () =>
        database.clients[0]!.query(
          "SELECT clockgrove.summary_reconstruction_state($1,document_id,current_version) AS state FROM clockgrove.actor_documents ORDER BY path",
          [TENANT],
        );
      const readStates = () =>
        withClientTransaction(database.clients[0]!, { authorization: system }, states);
      expect((await readStates()).rows.map((row) => (row as { state: string }).state)).toEqual([
        "pending",
        "pending",
      ]);
      await withClientTransaction(
        database.clients[0]!,
        {
          authorization: {
            ...authorization("a", ["private_cognition", "public_scene"]),
            tenantId: decodeOpaqueId(TENANT, "TenantId"),
            principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
          },
        },
        async () => {
          expect(
            (
              await database.clients[0]!.query(
                "SELECT document_id FROM clockgrove.actor_documents WHERE kind='summary'",
              )
            ).rows,
          ).toEqual([]);
          expect(
            (
              await database.clients[0]!.query(
                "SELECT content FROM clockgrove.actor_document_versions WHERE summary_evidence IS NOT NULL",
              )
            ).rows,
          ).toEqual([]);
        },
      );
      const store = ports.store as PostgreSqlConsolidationStore;
      const rebuild = () =>
        store.rebuildSummaries(
          scope,
          {
            slot: 0,
            simulationTime: 4000,
            policyVersion: ports.policy.policyVersion,
            reserveMicrousd: ports.policy.jobCeilingMicrousd,
            dailyBudgetMicrousd: ports.policy.dailyBudgetMicrousd,
          },
          16,
        );
      const blocked = await rebuild();
      expect(blocked.map((job) => job.consolidationId)).toEqual([blockerId]);
      expect(
        (await runConsolidation({ ...ports, decider: undefined }, scope, blockerId)).state,
      ).toBe("committed");
      const [first] = await rebuild();
      expect(first!.state).toBe("requested");
      // A fresh worker resumes the durable requested cursor before manifest creation.
      const resumed = await new PostgreSqlConsolidationStore(database.clients[0]!).read(
        scope,
        first!.consolidationId,
      );
      expect(resumed!.consolidationId).toBe(first!.consolidationId);
      expect((await runConsolidation(generated, scope, resumed!.consolidationId)).state).toBe(
        "committed",
      );
      const [second] = await rebuild();
      expect((await runConsolidation(generated, scope, second!.consolidationId)).state).toBe(
        "committed",
      );
      expect((await readStates()).rows.map((row) => (row as { state: string }).state)).toEqual([
        "available",
        "available",
      ]);
      expect(
        await database.truth(
          "SELECT string_agg(current_version::text,',' ORDER BY path) FROM clockgrove.actor_documents",
        ),
      ).toBe("2,2");
      expect(calls).toBe(3);
      // Rebuilding the current head does not reauthorize version 1 in an older manifest.
      expect(await evidence(reader)).toEqual(withdrawn);
      await remove(2);
      await remove(3);
      expect((await readStates()).rows.map((row) => (row as { state: string }).state)).toEqual([
        "non-reconstructible",
        "non-reconstructible",
      ]);
      for (let n = 0; n < 2; n++) {
        const [job] = await rebuild();
        expect((await runConsolidation(generated, scope, job!.consolidationId)).state).toBe(
          "failed",
        );
        expect((await store.read(scope, job!.consolidationId))!.reason).toBe(
          "consolidation-non-reconstructible",
        );
      }
      expect(calls).toBe(3);
      expect(
        await database.truth(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE event_id=ANY(ARRAY['episode-event-1','episode-event-2','episode-event-3'])",
        ),
      ).toBe("3");
    } finally {
      await database.close();
    }
  }, 60_000);

  it("pages past sixteen invalid summary heads whose owners already have running work", async () => {
    const { database, ports } = await world([]);
    try {
      await seedIngestedSources(database);
      const generated: ConsolidationPorts = {
        ...ports,
        decider: undefined,
        summarize: async ({ sources }) => ({
          sentences: [{ text: "The actor ate a snack.", cites: [...sources.keys()] }],
        }),
      };
      for (let n = 0; n < 17; n++) {
        const actorId = `fixture.recovery-${n}`;
        const payload = {
          ...episode(1, 1000),
          provenance: { ...episode(1, 1000).provenance, ownerActorId: actorId },
        };
        await database.truth(`INSERT INTO clockgrove.cognitive_events
          (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
          VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${actorId}',1,'episode-recovery-${n}','EpisodeRecorded',2,1000,'private_cognition',${json(payload)},'${hash(payload)}','system:world:${WORLD}','command-seed','authority-seed')`);
      }
      let trips = 0;
      const store = new PostgreSqlConsolidationStore({
        query(statement, values) {
          trips++;
          return database.clients[0]!.query(statement, values);
        },
      });
      const actors = Array.from({ length: 17 }, (_, n) => `fixture.recovery-${n}`);
      for (const page of [actors.slice(0, 16), actors.slice(16)]) {
        trips = 0;
        const jobs = await store.openDue(
          scope,
          page,
          0,
          4000,
          16,
          ports.policy,
          new AbortController().signal,
        );
        expect(trips).toBe(16);
        expect(jobs.map(({ job }) => job.actorId)).toEqual([...page].sort());
        for (const { job } of jobs)
          expect((await runConsolidation(generated, job, job.consolidationId)).state).toBe(
            "committed",
          );
      }
      const eligibleActor = await database.truth(
        "SELECT actor_id FROM clockgrove.actor_documents ORDER BY document_id DESC LIMIT 1",
      );
      await database.truth(`INSERT INTO clockgrove.ingestion_deletions (tenant_id,world_id,timeline_id,request_id,principal_id,privacy_class,command_id,authority_decision_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','ingestion:'||repeat('1',64),'principal-j-a','private_cognition','command-seed','authority-seed');
        INSERT INTO clockgrove.consolidation_jobs
          (tenant_id,world_id,timeline_id,space_id,actor_id,consolidation_id,slot,simulation_time,policy_version,reserved_microusd,state,principal_id)
        SELECT '${TENANT}','${WORLD}','${TIMELINE}','space-j-a',actor_id,'consolidation:'||repeat(md5(actor_id),2),1,4000,'${ports.policy.policyVersion}',0,'requested','system:world:${WORLD}'
          FROM clockgrove.actor_documents ORDER BY document_id LIMIT 16`);
      const jobs = await (ports.store as PostgreSqlConsolidationStore).rebuildSummaries(
        scope,
        {
          slot: 0,
          simulationTime: 4000,
          policyVersion: ports.policy.policyVersion,
          reserveMicrousd: ports.policy.jobCeilingMicrousd,
          dailyBudgetMicrousd: ports.policy.dailyBudgetMicrousd,
        },
        16,
      );
      expect(jobs.map((job) => [job.actorId, job.state])).toEqual([[eligibleActor, "requested"]]);
    } finally {
      await database.close();
    }
  }, 60_000);

  it("rotates stale recovery claims while reserving capacity for new rebuild owners", async () => {
    const { database, ports } = await world([]);
    try {
      await seedIngestedSources(database);
      const generated: ConsolidationPorts = {
        ...ports,
        decider: undefined,
        summarize: async ({ sources }) => ({
          sentences: [{ text: "The actor ate a snack.", cites: [...sources.keys()] }],
        }),
      };
      for (let n = 0; n < 18; n++) {
        const actorId = `fixture.recovery-${n}`;
        const payload = {
          ...episode(1, 1000),
          provenance: { ...episode(1, 1000).provenance, ownerActorId: actorId },
        };
        await database.truth(`INSERT INTO clockgrove.cognitive_events
          (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
          VALUES ('${TENANT}','${WORLD}','${TIMELINE}','${actorId}',1,'episode-recovery-${n}','EpisodeRecorded',2,1000,'private_cognition',${json(payload)},'${hash(payload)}','system:world:${WORLD}','command-seed','authority-seed')`);
        const actorScope = { ...scope, actorId };
        const opened = await openConsolidation(generated, {
          scope: actorScope,
          simulationTime: 4000,
        });
        if (opened.status !== "opened") throw new Error(`expected opened, got ${opened.status}`);
        expect(
          (await runConsolidation(generated, actorScope, opened.job.consolidationId)).state,
        ).toBe("committed");
      }
      const freshActor = await database.truth(
        "SELECT actor_id FROM clockgrove.actor_documents ORDER BY document_id LIMIT 1",
      );
      const eligibleActor = await database.truth(
        "SELECT actor_id FROM clockgrove.actor_documents ORDER BY document_id DESC LIMIT 1",
      );
      await database.truth(`INSERT INTO clockgrove.ingestion_deletions (tenant_id,world_id,timeline_id,request_id,principal_id,privacy_class,command_id,authority_decision_id)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','ingestion:'||repeat('1',64),'principal-j-a','private_cognition','command-seed','authority-seed');
        INSERT INTO clockgrove.consolidation_jobs
          (tenant_id,world_id,timeline_id,space_id,actor_id,consolidation_id,slot,simulation_time,policy_version,reserved_microusd,state,principal_id)
        SELECT '${TENANT}','${WORLD}','${TIMELINE}','space-j-a',actor_id,'consolidation:'||repeat(md5(actor_id),2),1,4000,'${ports.policy.policyVersion}',0,'requested','system:world:${WORLD}'
          FROM clockgrove.actor_documents ORDER BY document_id LIMIT 17;
        ALTER TABLE clockgrove.consolidation_jobs DISABLE TRIGGER consolidation_jobs_guard;
        UPDATE clockgrove.consolidation_jobs SET updated_at=statement_timestamp()-interval '16 minutes'
          WHERE state='requested' AND actor_id <> '${freshActor}';
        ALTER TABLE clockgrove.consolidation_jobs ENABLE TRIGGER consolidation_jobs_guard`);
      const rebuild = () =>
        (ports.store as PostgreSqlConsolidationStore).rebuildSummaries(
          scope,
          {
            slot: 0,
            simulationTime: 4000,
            policyVersion: ports.policy.policyVersion,
            reserveMicrousd: ports.policy.jobCeilingMicrousd,
            dailyBudgetMicrousd: ports.policy.dailyBudgetMicrousd,
          },
          16,
        );
      const jobs = await rebuild();
      expect(jobs).toHaveLength(16);
      expect(jobs.filter((job) => job.rebuild !== undefined).map((job) => job.actorId)).toEqual([
        eligibleActor,
      ]);
      const next = await rebuild();
      expect(next).toHaveLength(1);
      expect(new Set([...jobs, ...next].map((job) => job.actorId)).size).toBe(17);
      expect(next[0]?.actorId).not.toBe(freshActor);
    } finally {
      await database.close();
    }
  }, 60_000);

  it("adopts only bounded, cited actor summaries through the world system document writer", async () => {
    const { database, ports } = await world([]);
    try {
      const id = await openJob(ports, 4000);
      expect((await runConsolidationStep(ports, scope, id)).state).toBe("manifested");
      const documents = new PostgreSqlActorDocuments(database.clients[0]!);
      const auth = {
        ...authorization("a", ["private_cognition"]),
        tenantId: decodeOpaqueId(TENANT, "TenantId"),
        principalId: decodeOpaqueId(`system:world:${WORLD}`, "PrincipalId"),
      };
      const request = {
        ...scope,
        principalId: auth.principalId,
        changeSetId: "summary-one",
        consolidationId: id,
        path: "summaries/snack.md",
        proposal: { sentences: [{ text: "The keeper ate a snack.", cites: ["episode-event-1"] }] },
      };
      const first = await documents.summarize(auth, request);
      expect(first.status).toBe("committed");
      expect(
        await database.truth(
          "SELECT kind || '/' || write_class || '/' || current_version FROM clockgrove.actor_documents",
        ),
      ).toBe("summary/governed/1");
      expect(
        await database.truth(
          "SELECT content FROM clockgrove.actor_document_versions WHERE version=1",
        ),
      ).toBe("The keeper ate a snack. [event:episode-event-1]");
      expect(
        await database.truth(
          "SELECT principal_id FROM clockgrove.document_change_sets WHERE change_set_id='summary-one'",
        ),
      ).toBe("system:world:world-j-a");
      const bracketed = "The keeper ate [a snack].";
      const lineBreak = "The keeper ate\u2028a snack.";
      for (const [name, proposal, code] of [
        [
          "uncited",
          { sentences: [{ text: "The keeper ate a snack.", cites: [] }] },
          "document_scope_refused",
        ],
        [
          "foreign",
          { sentences: [{ text: "Another actor ate.", cites: ["foreign-private-event"] }] },
          "document_scope_refused",
        ],
        [
          "blank",
          { sentences: [{ text: " ", cites: ["episode-event-1"] }] },
          "document_scope_refused",
        ],
        [
          "bracketed",
          { sentences: [{ text: bracketed, cites: ["episode-event-1"] }] },
          "document_scope_refused",
        ],
        [
          "unicode-line",
          { sentences: [{ text: lineBreak, cites: ["episode-event-1"] }] },
          "document_scope_refused",
        ],
        [
          "large",
          { sentences: [{ text: `${"é".repeat(2048)}.`, cites: ["episode-event-1"] }] },
          "document_too_large",
        ],
      ] as const) {
        expect(
          await documents.summarize(auth, {
            ...request,
            changeSetId: name,
            expectedVersion: 1,
            proposal,
          }),
        ).toEqual({ status: "refused", changeSetId: name, operation: 1, code });
      }
      expect(
        await database.truth(
          "SELECT count(*) FROM clockgrove.document_change_sets WHERE status='refused' AND change_set_id IN ('uncited','foreign','blank','bracketed','unicode-line','large')",
        ),
      ).toBe("6");
      expect(
        await documents.change(auth, {
          ...scope,
          principalId: auth.principalId,
          personaId: null,
          changeSetId: "generic-summary",
          proposer: { kind: "operator" },
          operations: [
            { op: "patch", path: request.path, expectedVersion: 1, content: "Uncited material." },
          ],
        }),
      ).toMatchObject({ status: "refused", code: "write_class_refused" });
      expect(
        await documents.summarize(
          { ...auth, principalId: decodeOpaqueId("principal-j-a", "PrincipalId") },
          {
            ...request,
            changeSetId: "read-ceiling-summary",
            principalId: "principal-j-a",
          },
        ),
      ).toMatchObject({ status: "refused", code: "write_class_refused" });
      for (const [content, evidenceText] of [
        ["Forged.", "The keeper ate a snack."],
        [`${bracketed} [event:episode-event-1]`, bracketed],
        [`${lineBreak} [event:episode-event-1]`, lineBreak],
        // Whitespace-only and padded entries fail here as in citedSummaryContent (String.trim).
        ["\t [event:episode-event-1]", "\t"],
        ["\u00a0Dr. Fox arrived. [event:episode-event-1]", "\u00a0Dr. Fox arrived."],
      ]) {
        await expect(
          withClientTransaction(database.clients[0]!, { authorization: auth }, () =>
            database.clients[0]!.query(
              `INSERT INTO clockgrove.actor_document_versions
              (tenant_id,document_id,version,world_id,timeline_id,actor_id,state,content,byte_length,
                source_hash,change_set_id,summary_evidence)
              SELECT tenant_id,document_id,2,world_id,timeline_id,actor_id,'active',$1::text,
                octet_length($1::text),encode(sha256(convert_to($1::text,'UTF8')),'hex'),change_set_id,
                jsonb_set(summary_evidence,'{sentences,0,text}',to_jsonb($2::text))
              FROM clockgrove.actor_document_versions WHERE version=1`,
              [content, evidenceText],
            ),
          ),
        ).rejects.toMatchObject({ code: "CG023" });
      }
      expect(
        await documents.summarize(auth, {
          ...request,
          changeSetId: "summary-two",
          expectedVersion: 1,
          proposal: {
            sentences: [
              {
                text: 'The keeper said "I ate." and the bowl was empty.',
                cites: ["episode-event-1"],
              },
            ],
          },
        }),
      ).toMatchObject({ status: "committed" });
      expect(
        await database.truth(
          "SELECT string_agg(version::text, ',' ORDER BY version) FROM clockgrove.actor_document_versions",
        ),
      ).toBe("1,2");
      expect(
        await database.truth(
          "SELECT content FROM clockgrove.actor_document_versions WHERE version=1",
        ),
      ).toBe("The keeper ate a snack. [event:episode-event-1]");
    } finally {
      await database.close();
    }
  });

  it("finds the newest public event without checking the world's whole record", async () => {
    const { database, ports } = await world([]);
    try {
      const client = database.clients[0]!;
      for (let n = 1; n <= 20; n += 1) {
        const request = journalRequest("a", `public-${n}`, "public_scene", ["public_scene"]);
        request.events[0]!.simulationTime = String(50_000 + n);
        await run(new PostgreSqlJournal(client), request);
      }
      // The planner knows the record's size, as it does in a world that has run for a while.
      await database.truth("ANALYZE clockgrove.journal_events");
      await database.truth("GRANT SET ON PARAMETER track_functions TO clockgrove_runtime");
      await client.query("SET track_functions = 'pl'");
      const audience = { kind: "world" as const, id: WORLD };
      const { newestEpisode } = await ports.store.cadence({ ...scope, actorId: null, audience });
      expect(newestEpisode).toBe(50_020);
      await client.query("SELECT pg_stat_force_next_flush()");
      expect(
        await database.truth(
          "SELECT calls FROM pg_stat_user_functions WHERE funcname = 'shared_consolidation_source'",
        ),
      ).toBe("1");
    } finally {
      await database.close();
    }
  }, 30_000);

  it("freezes only evidence at or before the delayed job simulation time", async () => {
    const { database, ports } = await world([]);
    try {
      const quiet = { ...ports, decider: undefined };
      // A later job already advanced the durable head before this delayed slot is manifested.
      const later = await openJob(quiet, DAY * 8);
      expect((await runConsolidation(quiet, scope, later)).state).toBe("committed");
      expect(
        Number(await database.truth("SELECT revision FROM clockgrove.actor_beliefs")),
      ).toBeGreaterThan(1);
      const id = await openJob(quiet, 2500);
      expect((await runConsolidation(quiet, scope, id)).state).toBe("committed");
      const job = (await quiet.store.read(scope, id))!;
      expect(job.manifest!.items.map((item) => item.eventId)).toEqual([
        seeded[1].eventId,
        seeded[0].eventId,
      ]);
      expect(job.manifest!.maintenance!.sources.map((item) => item.eventId)).toEqual([
        seeded[0].eventId,
        seeded[1].eventId,
      ]);
      expect(job.decisions).toEqual([]);
      expect(job.committedEventIds).toEqual([]);
    } finally {
      await database.close();
    }
  }, 30_000);
  it("atomically decays quiet beliefs, consolidates revisions and preserves inaccessible evidence with replay", async () => {
    const { database, ports } = await world([]);
    try {
      const quiet = {
        ...ports,
        decider: undefined,
        policy: { ...ports.policy, revisionLimit: 1, salienceFloor: 6000 },
      };
      const before = await database.truth(
        "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events",
      );
      const id = await openJob(quiet, DAY * 8);
      expect((await runConsolidation(quiet, scope, id)).state).toBe("committed");
      expect(
        await database.truth(
          "SELECT confidence || '/' || status || '/' || revision FROM clockgrove.actor_beliefs",
        ),
      ).toBe("6500/consolidated/3");
      expect(
        await database.truth(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type = 'EpisodeAccessibilityChanged'",
        ),
      ).toBe("3");
      expect(
        await database.truth(
          "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events WHERE actor_sequence <= 4",
        ),
      ).toBe(before);
      const job = (await quiet.store.read(scope, id))!;
      const stored = await quiet.store.payloads(job, [
        ...job.manifest!.items.map((item) => item.eventId),
        ...job.manifest!.maintenance!.sources.map((item) => item.eventId),
      ]);
      const committed = await quiet.store.committedEvents(job);
      const replay = replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, committed);
      expect(replay.drafts.map((draft) => canonicalBytes(draft.payload))).toEqual(
        committed.map((event) => canonicalBytes(event.payload)),
      );
      expect(replay.drafts.map((draft) => draft.payloadHash)).toEqual(
        committed.map((event) => hash(event.payload)),
      );
      const confidenceChanged = committed.map((event) => {
        if (event.type !== "BeliefRevised") return event;
        const payload = { ...event.payload, confidence: 6501 };
        return { ...event, payload, payloadHash: hash(payload) };
      });
      expect(confidenceChanged.map((event) => event.eventId)).toEqual(
        committed.map((event) => event.eventId),
      );
      expect(
        replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, confidenceChanged).matches,
      ).toBe(false);
      const missingRecord = committed.filter((event) => event.type !== "ConsolidationRecorded");
      expect(replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, missingRecord).matches).toBe(
        false,
      );
      const alteredRecord = committed.map((event) =>
        event.type === "ConsolidationRecorded"
          ? { ...event, payload: { ...event.payload, manifestHash: "changed" } }
          : event,
      );
      expect(replayConsolidation(job, stored, DEFAULT_BELIEF_POLICY, alteredRecord).matches).toBe(
        false,
      );
      expect(() =>
        replayConsolidation(
          { ...job, manifestHash: "changed" },
          stored,
          DEFAULT_BELIEF_POLICY,
          committed,
        ),
      ).toThrow(expect.objectContaining({ code: "consolidation-manifest-changed" }));
      expect(replay.matches).toBe(true);
      expect(
        replay.drafts
          .filter((draft) => draft.type === "BeliefRevised")
          .map((draft) => [draft.payload.confidence, draft.payload.status]),
      ).toEqual([
        [6500, "weakened"],
        [6500, "consolidated"],
      ]);
      expect(
        replay.drafts.find((draft) => draft.payload.status === "consolidated")?.payload
          .revisionSummary,
      ).toEqual({
        count: 2,
        firstRevisionId: seeded[1].eventId,
        lastRevisionId: beliefRevisionId(BELIEF, TIMELINE, 2),
        netConfidenceChange: -1000,
        revisionIds: [seeded[1].eventId, beliefRevisionId(BELIEF, TIMELINE, 2)],
      });
      expect((await runConsolidation(quiet, scope, id)).state).toBe("committed");
      expect(await database.truth("SELECT count(*) FROM clockgrove.cognitive_events")).toBe("10");
    } finally {
      await database.close();
    }
  }, 30_000);
  it("reserves accessibility writes for the world system and retains cited rows beside a consolidated head", async () => {
    const database = await openJournalDatabase(1);
    try {
      await seed(database);
      const client = database.clients[0]!;
      const consolidationId = `consolidation:${"c".repeat(64)}`;
      const firstRevisionId = seeded[1].eventId;
      const provenance = {
        ownerActorId: KEEPER,
        sources: [consolidationId, firstRevisionId, "episode-event-1"].map((id) => ({
          kind: "event",
          id,
          revision: 1,
        })),
        acquisition: "consolidation",
        epistemic: "inferred",
        policyVersion: "p1",
        modelVersion: "none",
      };
      const payload = {
        episodeId: "episode-1",
        accessibility: "inaccessible",
        consolidationId,
        provenance,
        simulationTime: DAY,
      };
      const draft: CognitiveEventDraft = {
        eventId: decodeOpaqueId("episode-accessibility-1", "EventId"),
        type: "EpisodeAccessibilityChanged",
        schemaVersion: 1,
        actorId: KEEPER,
        simulationTime: BigInt(DAY),
        privacyClass: "private_cognition",
        payload,
        payloadHash: hash(payload),
      };
      const fixtureAuth = authorization("a", ["private_cognition"]);
      const auth = {
        ...fixtureAuth,
        tenantId: decodeOpaqueId(fixtureAuth.tenantId, "TenantId"),
        principalId: decodeOpaqueId(fixtureAuth.principalId, "PrincipalId"),
      };
      const journal = new PostgreSqlCognitiveJournal(client);
      await expect(
        journal.append(
          auth,
          scope,
          { commandId: "command-seed", authorityDecisionId: "authority-seed" },
          [draft],
        ),
      ).rejects.toBeInstanceOf(BeliefRouteError);
      const insert = (
        eventId: string,
        type: string,
        version: number,
        sequence: number,
        body: unknown,
        principalId: string,
      ) =>
        client.query(
          `INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type, schema_version,
          simulation_time, privacy_class, payload, payload_hash, principal_id, command_id, authority_decision_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'private_cognition',$10::jsonb,$11,$12,'command-seed','authority-seed')`,
          [
            TENANT,
            WORLD,
            TIMELINE,
            KEEPER,
            sequence,
            eventId,
            type,
            version,
            DAY,
            JSON.stringify(body),
            hash(body),
            principalId,
          ],
        );
      await expect(
        withClientTransaction(client, { authorization: auth }, () =>
          insert(draft.eventId, draft.type, 1, 5, payload, auth.principalId),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const old = await database.truth(
        "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events",
      );
      const head = {
        ...belief,
        provenance,
        consolidationId,
        status: "consolidated",
        revision: 2,
        previousRevisionId: firstRevisionId,
        revisionSummary: {
          count: 1,
          firstRevisionId,
          lastRevisionId: firstRevisionId,
          netConfidenceChange: 0,
          revisionIds: [firstRevisionId],
        },
        simulationTime: DAY,
      };
      const system = {
        ...auth,
        principalId: decodeOpaqueId(`system:world:${WORLD}`, "PrincipalId"),
      };
      await withClientTransaction(client, { authorization: system }, async () => {
        await insert(draft.eventId, draft.type, 1, 5, payload, system.principalId);
        const revisionId = beliefRevisionId(BELIEF, TIMELINE, 2);
        await insert(revisionId, "BeliefRevised", 2, 6, head, system.principalId);
        await client.query(
          `UPDATE clockgrove.actor_beliefs SET revision=2, revision_event_id=$1, status='consolidated', payload=$2::jsonb WHERE tenant_id=$3 AND belief_id=$4`,
          [revisionId, JSON.stringify(head), TENANT, BELIEF],
        );
      });
      expect(
        await database.truth(
          "SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id) FROM clockgrove.cognitive_events WHERE actor_sequence <= 4",
        ),
      ).toBe(old);
      expect(
        await database.truth("SELECT revision || '/' || status FROM clockgrove.actor_beliefs"),
      ).toBe("2/consolidated");
      // A member of the world's one space admitting private cognition reads the keeper (issue 1236).
      await database.truth(`INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${TENANT}','${WORLD}','${TIMELINE}','space-j-a','principal-j-a','member-reader','persona-reader','{}','{}','{"version":1,"allowedCategories":["private_cognition"]}',now())`);
      const read = await journal.readActor(auth, scope, KEEPER, { limit: 10 });
      expect(read.find((event) => event.eventId === draft.eventId)?.payload).toEqual(payload);
      expect(read.find((event) => event.eventId === firstRevisionId)?.payload).toEqual(belief);
    } finally {
      await database.close();
    }
  });

  it("freezes the keeper's manifest, refuses an uncited source and commits byte-identical proposals and events in two databases, replayed without a model", async () => {
    const [a, b] = [await world(), await world()];
    try {
      const ids = [];
      for (const { ports } of [a, b]) {
        const id = await openJob(ports);
        expect(await runConsolidation(ports, scope, id)).toEqual({
          state: "committed",
          step: "commit",
        });
        ids.push(id);
      }
      const [jobA, jobB] = await Promise.all([
        a.ports.store.read(scope, ids[0]!),
        b.ports.store.read(scope, ids[1]!),
      ]);
      const {
        distillationMinimumChoices,
        distillationWindow,
        distillationDisagreementCeilingBp,
        ...maintenancePolicy
      } = DEFAULT_CONSOLIDATION_POLICY;
      expect([
        distillationMinimumChoices,
        distillationWindow,
        distillationDisagreementCeilingBp,
      ]).toEqual([20, 50, 500]);
      const manifest = {
        maintenance: {
          keepsEvidence: true,
          policy: maintenancePolicy,
          sources: seeded.map(({ eventId, payload }) => ({
            eventId,
            payload,
            payloadHash: hash(payload),
            simulationTime: payload.simulationTime,
          })),
        },
        schemaVersion: 1,
        consolidationId: ids[0],
        worldId: WORLD,
        timelineId: TIMELINE,
        actorId: KEEPER,
        slot: 0,
        policyVersion: DEFAULT_CONSOLIDATION_POLICY.policyVersion,
        beliefPolicyVersion: DEFAULT_BELIEF_POLICY.policyVersion,
        modelVersion: "consolidation-evidence",
        items: [...seeded].reverse().map(({ eventId, type, payload }) => ({
          kind: type === "BeliefRevised" ? "belief" : "episode",
          id: "beliefId" in payload ? payload.beliefId : payload.episodeId,
          eventId,
          revision: 1,
          payloadHash: hash(payload),
          simulationTime: payload.simulationTime,
        })),
      };
      expect(jobA!.manifest).toEqual(manifest);
      expect(jobA!.manifestHash).toBe(hash(manifest));
      expect(
        await a.database.truth(
          "SELECT string_agg(payload ->> 'manifestHash', ',') FROM clockgrove.cognitive_events WHERE event_type = 'ConsolidationRecorded'",
        ),
      ).toBe(hash(manifest));
      expect(jobA!.committedEventIds).toEqual(REVISED);

      const [first] = jobA!.proposals!;
      const uncited = { ...first!, cites: [first!.cites[0]!, "event-outside-manifest"] };
      const check = () => checkConsolidationProposals(jobA!.manifest!, [uncited]);
      expect(check).toThrow(ConsolidationRefusal);
      expect(check).toThrow(expect.objectContaining({ code: "consolidation-uncited-source" }));

      expect(ids[1]).toBe(ids[0]);
      expect(JSON.stringify(jobB!.proposals)).toBe(JSON.stringify(jobA!.proposals));
      expect(jobB!.proposalsHash).toBe(jobA!.proposalsHash);
      expect(await committedEvents(b.database)).toBe(await committedEvents(a.database));
      expect(await counts(a.database)).toBe("7/7/1");

      expect(a.decider.calls).toHaveLength(2);
      const stored = await a.ports.store.payloads(
        scope,
        manifest.items.map((item) => item.eventId),
      );
      const replay = replayConsolidation(
        jobA!,
        stored,
        DEFAULT_BELIEF_POLICY,
        await a.ports.store.committedEvents(jobA!),
      );
      expect(replay.matches).toBe(true);
      expect(replay.proposalsHash).toBe(jobA!.proposalsHash);
      const observation = JSON.parse(
        await a.database.truth(`SELECT jsonb_build_object('label',inferred.payload->'provenance'->>'epistemic','sourceEventId',source.event_id)
        FROM clockgrove.cognitive_events inferred CROSS JOIN LATERAL jsonb_array_elements(inferred.payload->'provenance'->'sources') AS ref(item)
        JOIN clockgrove.cognitive_events source ON source.event_id=ref.item->>'id' AND source.tenant_id=inferred.tenant_id
        WHERE inferred.event_type='BeliefRevised' AND inferred.payload->'provenance'->>'epistemic'='inferred'
        ORDER BY inferred.actor_sequence,source.actor_sequence LIMIT 1`),
      );
      expect(observation.label).toBe("inferred");
      await recordWave6Observation("epistemicProvenance", {
        file: "apps/runtime/test/consolidation.postgres.test.ts",
        fullName:
          "consolidation jobs over PostgreSQL freezes the keeper's manifest, refuses an uncited source and commits byte-identical proposals and events in two databases, replayed without a model",
        evidence: { observations: [observation] },
      });
      expect(a.decider.calls).toHaveLength(2);
    } finally {
      await Promise.all([a.database.close(), b.database.close()]);
    }
  });

  it("resumes after a crash at each step to one commit, and a route down fails the job leaving cognition as it was", async () => {
    let crash = "";
    const once = (point: string) => {
      if (crash === point) {
        crash = "";
        throw new Error(`crash ${point}`);
      }
    };
    class CrashingStore extends PostgreSqlConsolidationStore {
      override async manifest(...args: Parameters<ConsolidationStore["manifest"]>) {
        const moved = await super.manifest(...args);
        once("manifest");
        return moved;
      }
      override async decide(...args: Parameters<ConsolidationStore["decide"]>) {
        const moved = await super.decide(...args);
        once("decide");
        return moved;
      }
      override async checkpointDecision(
        ...args: Parameters<ConsolidationStore["checkpointDecision"]>
      ) {
        const saved = await super.checkpointDecision(...args);
        once("checkpoint");
        return saved;
      }
      override async commit(...args: Parameters<ConsolidationStore["commit"]>) {
        const outcome = await super.commit(...args);
        once("after-commit");
        return outcome;
      }
    }
    // Throws inside the commit transaction, on the ConsolidationRecorded insert.
    const crashingClient = (client: PostgreSqlClient): PostgreSqlClient => ({
      query: async (text, values) => {
        if (
          text.includes("INSERT INTO clockgrove.cognitive_events") &&
          values?.[5] === "ConsolidationRecorded"
        )
          once("in-commit");
        return client.query(text, values);
      },
    });
    let clean = "";
    for (const point of ["manifest", "checkpoint", "decide", "in-commit", "after-commit"]) {
      const { database, decider, ports } = await world(
        undefined,
        (client) => new CrashingStore(crashingClient(client)),
      );
      try {
        const id = await openJob(ports);
        crash = point;
        await expect(runConsolidation(ports, scope, id)).rejects.toThrow(`crash ${point}`);
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        expect(decider.calls).toHaveLength(2);
        expect((await ports.store.read(scope, id))!.committedEventIds).toEqual(REVISED);
        expect(await counts(database)).toBe("7/7/1");
        const events = await committedEvents(database);
        clean ||= events;
        expect(events).toBe(clean);
      } finally {
        await database.close();
      }
    }

    const down = await world([{ kind: "http", status: 503 }]);
    try {
      const cognition = () =>
        down.database.truth(
          `SELECT (SELECT string_agg(event_id || payload_hash || payload::text, ';' ORDER BY event_id)
                     FROM clockgrove.cognitive_events)
               || '|' || (SELECT string_agg(belief_id || revision || revision_event_id || confidence
                            || status || payload::text, ';') FROM clockgrove.actor_beliefs)`,
        );
      const before = await cognition();
      const id = await openJob(down.ports);
      expect((await runConsolidation(down.ports, scope, id)).state).toBe("failed");
      const job = await down.ports.store.read(scope, id);
      expect([job!.failedStep, job!.reason]).toEqual(["decide", "consolidation-model-failed"]);
      expect(await counts(down.database)).toBe("4/4/0");
      expect(await cognition()).toBe(before);
    } finally {
      await down.database.close();
    }
  });

  it("commits again a job that an undo put back to where it was decided", async () => {
    const { database, ports } = await world();
    try {
      const at = `'${TENANT}', '${WORLD}', '${TIMELINE}'`;
      await database.truth(
        `INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id) VALUES (${at});
          INSERT INTO clockgrove.partition_states (tenant_id, world_id, timeline_id, partition_id, space_id, revision,
              covered_head_sequence, simulation_time, document_version, document, document_hash, state_hash)
            VALUES (${at}, 'partition-j-a', 'space-j-a', 1, 0, 0, 3, '[]', repeat('a', 64), repeat('a', 64))`,
      );
      const id = await openJob(ports);
      for (let state = ""; state !== "decided"; )
        ({ state } = await runConsolidationStep(ports, scope, id));
      await database.truth(`INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, entry, xid, seen)
        VALUES (${at}, 'principal-j-a', false, pg_current_xact_id(), pg_current_snapshot())`);
      expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
      const events = await committedEvents(database);
      const opened = {
        tenantId: TENANT,
        timelineId: TIMELINE,
        route: { partitionId: "partition-j-a" },
      };
      await database.truth(`SET app.tenant_id = '${TENANT}'; SET app.principal_id = 'principal-j-a';
        SET app.journal_command = '${JSON.stringify(opened)}'; SELECT clockgrove.take_back('{"kind": "undo"}', false)`);
      expect(await counts(database)).toBe("4/4/0");
      expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
      expect(await committedEvents(database)).toBe(events);
      const job = (await ports.store.read(scope, id))!;
      expect(await ports.store.committedEvents(job)).toHaveLength(3);
    } finally {
      await database.close();
    }
  });
  it("refuses changed policies or model aliases before making a model call", async () => {
    const { database, decider, ports } = await world();
    try {
      const changedPolicy = {
        ...ports,
        policy: { ...ports.policy, policyVersion: "consolidation@new" },
      };
      const requested = await openJob(ports);
      expect(await runConsolidationStep(changedPolicy, scope, requested)).toEqual({
        state: "failed",
        step: "manifest",
      });
      const variants = [
        changedPolicy,
        { ...ports, beliefPolicy: { ...ports.beliefPolicy, policyVersion: "belief@new" } },
        { ...ports, policy: { ...ports.policy, modelAlias: "another-model" } },
      ];
      for (const [index, changed] of variants.entries()) {
        const id = await openJob(ports, (index + 1) * DAY);
        expect(await runConsolidationStep(ports, scope, id)).toEqual({
          state: "manifested",
          step: "manifest",
        });
        expect(await runConsolidationStep(changed, scope, id)).toEqual({
          state: "failed",
          step: "decide",
        });
        expect((await ports.store.read(scope, id))?.reason).toBe("consolidation-policy-changed");
      }
      expect(decider.calls).toHaveLength(0);
      expect(await counts(database)).toBe("4/4/0");
    } finally {
      await database.close();
    }
  });

  it("opens one job per eligible slot even without new episodes, within budget and only when on", async () => {
    const { database, decider, ports } = await world();
    try {
      const off = { ...ports, policy: { ...DEFAULT_CONSOLIDATION_POLICY, consolidation: false } };
      expect(await openConsolidation(off, { scope, simulationTime: 10_000 })).toEqual({
        status: "off",
      });

      const poor = {
        ...ports,
        policy: { ...DEFAULT_CONSOLIDATION_POLICY, dailyBudgetMicrousd: 1000 },
      };
      const skipped = await openConsolidation(poor, { scope, simulationTime: 10_000 });
      const job = { state: "skipped", reason: "daily-budget-exhausted", reservedMicrousd: 0 };
      expect(skipped).toMatchObject({ status: "skipped", job });
      const skippedId = (skipped as { job: { consolidationId: string } }).job.consolidationId;
      expect(await runConsolidation(ports, scope, skippedId)).toEqual({
        state: "skipped",
      });
      expect(decider.calls).toHaveLength(0);

      const id = await openJob(ports, DAY + 10_000);
      const again = await openConsolidation(ports, { scope, simulationTime: DAY + 20_000 });
      expect([again.status, "job" in again && again.job.consolidationId]).toEqual(["existing", id]);
      expect(await openConsolidation(ports, { scope, simulationTime: 2 * DAY })).toEqual({
        status: "busy",
        runningId: id,
      });
      expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
      const quiet = await openJob(ports, 2 * DAY);
      expect(quiet).not.toBe(id);
      expect(await openConsolidation(ports, { scope, simulationTime: 2 * DAY + 1 })).toMatchObject({
        status: "existing",
        job: { consolidationId: quiet, slot: 2 },
      });
      expect(
        await database.truth(
          "SELECT string_agg(state, ',' ORDER BY slot) FROM clockgrove.consolidation_jobs",
        ),
      ).toBe("skipped,committed,requested");
    } finally {
      await database.close();
    }
  });
});
