import { decodeCanonicalNode, openConsolidation, runConsolidation } from "@clockgrove/application";
import { decodeConversationSession } from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { PostgreSqlActorDocuments, PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { consolidationSummaryRoute } from "../src/consolidation.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/field-guide.journey.postgres.test.ts";
const title = "an elder earns and revises a private rain guide from her own shelter observations";
it.skipIf(isNativeWorldOwnerChild())(
  title,
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "preserves the elder's first edition after contradictory shelter evidence",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const actorId = "fixture.companion";
        const state = decodeCanonicalNode(
          JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
        ) as { state: { lifecycle: { entries: unknown[] } } };
        expect(state.state.lifecycle.entries).toContainEqual(
          expect.objectContaining({ objectId: actorId, bornAt: 0n, stageIndex: 3 }),
        );
        const perceptionRoute = `/scene/perception-passes?${new URLSearchParams(owner.scope)}`;
        const perceive = async () => {
          const result = await owner.request(perceptionRoute, null);
          expect(result.status).toBe(200);
        };
        const revisionQuery = "SELECT revision FROM clockgrove.partition_states";
        let sequence = 0;
        const command = async (type: string, payload: object) => {
          const id = `guide-command-${++sequence}`;
          const revision = BigInt(await owner.sql(revisionQuery));
          const submission = {
            ...advanceCommand(owner.world, id, 0n, revision),
            type,
            payload,
          };
          let result = await owner.submit(submission);
          if (
            result.status === 409 &&
            JSON.stringify(result.body) === '{"error":"world_command_conflict","kind":"partition"}'
          ) {
            result = await owner.submit({
              ...submission,
              expected: Object.assign({}, submission.expected, {
                partitionRevision: BigInt(await owner.sql(revisionQuery)),
              }),
            });
          }
          expect(result, JSON.stringify(result)).toMatchObject({ status: 200 });
          await perceive();
        };
        const moveToShelter = (y: bigint) =>
          command("movement.start", {
            schemaVersion: 1,
            objectId: actorId,
            destination: {
              kind: "pose",
              pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [9000n, y] },
            },
            unitsPerSecond: 1000n,
          });
        await moveToShelter(18000n);
        await command("world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
        const scope = { ...owner.scope, actorId };
        const alias = productionAliases("consolidation.summary", "unused")[0]!;
        let calls = 0;
        const editions: string[] = [];
        for (const [index, destination] of [
          [1, "fixture.den"],
          [2, "fixture.porch"],
        ] as const) {
          if (index === 2) {
            await command("object.retire", {
              schemaVersion: 1,
              objectId: "fixture.den",
              disposition: "discard",
            });
            await moveToShelter(10000n);
          }
          expect(
            (
              await owner.submit(
                advanceCommand(
                  owner.world,
                  `guide-advance-${index}`,
                  112n * 86_400_000n + (index === 1 ? 120_000n : 600_000n),
                  BigInt(await owner.sql(revisionQuery)),
                ),
              )
            ).status,
          ).toBe(200);
          await perceive();
          const evidence = JSON.parse(
            await owner.sql(
              `SELECT json_agg(json_build_object('id',event_id,'payload',payload)) FROM clockgrove.cognitive_events WHERE actor_id='${actorId}' AND (event_type='EpisodeRecorded' AND payload->>'sourceEventType'='movement.completed' OR event_type='BeliefRevised' AND payload->'proposition'->>'relation'='shelters' AND payload->'proposition'->>'subject'='${destination}')`,
            ),
          ) as { id: string; payload: Record<string, unknown> }[];
          const belief = evidence.find(
            (item) =>
              (item.payload.proposition as { subject?: string } | undefined)?.subject ===
              destination,
          )!;
          expect(belief.payload.provenance).toMatchObject({
            ownerActorId: actorId,
            acquisition: "direct-perception",
          });
          const episode = evidence.find(
            (item) =>
              item.payload.episodeId === belief.payload.episodeId &&
              item.payload.sourceEventType === "movement.completed",
          )!;
          expect(episode.payload.participants).toContain(actorId);
          const proposal = {
            guide: {
              title: "Where to shelter in rain",
              audience: { kind: "actor", actorId },
              changes: {
                what: index === 1 ? "First edition" : "Use the porch instead of the den",
                why:
                  index === 1
                    ? "Observed dry shelter"
                    : "The den was retired; the porch now shelters me",
              },
            },
            sentences: [
              {
                text: `Shelter in ${destination}.`,
                cites: [episode.id, belief.id],
                confidence: 7500,
                limits: "While this shelter remains available in rain",
              },
            ],
          };
          const provider = new ScriptedModelProvider({
            [alias.routes[0]!.id]: [
              {
                kind: "reply",
                chunks: [JSON.stringify(proposal)],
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
          await owner.withSqlClient(async (client) => {
            const ports = {
              store: new PostgreSqlConsolidationStore(client),
              policy: DEFAULT_CONSOLIDATION_POLICY,
              beliefPolicy: DEFAULT_BELIEF_POLICY,
              decider: undefined,
              summarize: consolidationSummaryRoute(gateway, {
                tenantId: scope.tenantId,
                worldId: scope.worldId,
                actorId,
              }),
            };
            const simulationTime =
              Number(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")) +
              index * DEFAULT_CONSOLIDATION_POLICY.cadenceMs;
            const opened = await openConsolidation(ports, { scope, simulationTime });
            if (opened.status !== "opened") throw new Error(opened.status);
            expect((await runConsolidation(ports, scope, opened.job.consolidationId)).state).toBe(
              "committed",
            );
          });
          calls += provider.calls.length;
          const content = await owner.sql(
            `SELECT content FROM clockgrove.actor_document_versions WHERE version=${index}`,
          );
          expect(content).toContain(
            `Shelter in ${destination}. [event:${episode.id}] [event:${belief.id}] Confidence: 7500/10000; limits: While this shelter remains available in rain`,
          );
          const projected = JSON.parse(
            await owner.sql(`SELECT clockgrove.recipient_guide_edition(actor_id,document_id,version,summary_evidence)
              FROM clockgrove.actor_document_versions WHERE version=${index}`),
          );
          expect(projected).toEqual({
            documentId: expect.any(String),
            authorActorId: actorId,
            version: index,
            title: proposal.guide.title,
            changes: proposal.guide.changes,
            sentences: [
              {
                text: `Shelter in ${destination}.`,
                confidence: 7500,
                limits: "While this shelter remains available in rain",
                citationOrdinals: [1, 2],
              },
            ],
          });
          editions.push(content);
        }
        expect(calls).toBe(2);
        expect(editions[1]).toContain("Changed: Use the porch instead of the den");
        expect(
          await owner.sql("SELECT content FROM clockgrove.actor_document_versions WHERE version=1"),
        ).toBe(editions[0]);
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'
          WHERE principal_id='principal-runtime'`);
        const opened = await owner.request(
          "/v1/runtime/conversations/create",
          { version: 1, ...owner.scope, actorId: "fixture.keeper" },
          "local-reader-session",
        );
        expect(opened.status).toBe(200);
        const sessionId = decodeConversationSession(opened.body).sessionId;
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        for (const [messageId, extra] of [
          ["unpublished-edition", {}],
          ["unpublished-citation", { citationOrdinal: 1 }],
        ] as const) {
          const result = await owner.request(
            "/v1/runtime/talk",
            {
              version: 1,
              ...owner.scope,
              sessionId,
              messageId,
              text: `fixture:use guide.read ${JSON.stringify({ documentId, version: 1, ...extra })}`,
            },
            "local-reader-session",
          );
          expect(result.status).toBe(200);
          const evidence = await owner.withSqlClient(
            async (client) =>
              (
                await client.query(
                  `SELECT step.status,step.outcome_code,step.capability_evidence->'result' AS result
             FROM clockgrove.agent_runs run JOIN clockgrove.run_steps step USING(tenant_id,session_id,run_id)
             WHERE run.session_id=$1 AND run.input_message_id=$2 AND step.tool='guide.read'`,
                  [sessionId, messageId],
                )
              ).rows,
          );
          expect(evidence).toEqual([
            {
              status: "failed",
              outcome_code: "guide_unavailable",
              result: { refused: "guide_unavailable" },
            },
          ]);
        }
        await owner.withSqlClient(async (client) => {
          await client.query("BEGIN");
          try {
            await client.query("SET LOCAL ROLE clockgrove_runtime");
            await client.query(
              `SELECT set_config('app.tenant_id',$1,true),
              set_config('app.principal_id','principal-runtime',true),
              set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","conversation"]}',true)`,
              [owner.scope.tenantId],
            );
            const documents = new PostgreSqlActorDocuments(client);
            const versions = [1, 2].map((version) => ({
              documentId,
              version,
              kind: "field-guide" as const,
            }));
            expect(
              (await documents.candidates(owner.scope.tenantId, sessionId)).map(
                (doc) => doc.documentId,
              ),
            ).not.toContain(documentId);
            expect(await documents.contents(owner.scope.tenantId, versions, sessionId)).toEqual(
              new Map(),
            );
          } finally {
            await client.query("ROLLBACK");
          }
        });
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
