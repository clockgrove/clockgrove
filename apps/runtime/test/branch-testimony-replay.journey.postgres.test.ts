// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 24.7
// test-claim: Exact listener replay uses testimony confidence at the fork and retains the
//   listener’s evidence audience
import {
  beliefPolicyOf,
  perceptionPolicyOf,
  rebuildActorCognition,
  relationshipPolicyOf,
} from "@clockgrove/application";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-testimony-replay.journey.postgres.test.ts";
const keeper = "fixture.keeper";
const companion = "fixture.companion";
const porch = "fixture.porch";
it.skipIf(isNativeWorldOwnerChild())(
  "keeps inherited testimony in exact branch replay",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "replays the listener's hearsay with the speaker's confidence at the fork",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const liveScope = decodeBrowserScope(owner.scope);
        const live = liveScope.timelineId;
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-command','runtime:world-inspect','runtime:world-observe'])),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}' WHERE timeline_id='${live}'`,
        );
        const settle = async (timelineId: string) => {
          const query = new URLSearchParams({ ...owner.scope, timelineId });
          expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
            settled: true,
          });
          await owner.request(`/scene/perception-passes?${query}`, null);
        };
        const tell = async (
          timelineId: string,
          actorId: string,
          recipientId: string,
          messageId: string,
        ) => {
          const post = (path: string, fields: object) =>
            owner.request(path, { version: 1, ...owner.scope, timelineId, ...fields });
          const created = await post("/v1/runtime/conversations/create", { actorId });
          expect(created.status, JSON.stringify(created.body)).toBe(200);
          const result = await post("/v1/runtime/talk", {
            sessionId: decodeConversationSession(created.body).sessionId,
            messageId,
            text: `fixture:use world.command ${JSON.stringify({ type: "social.tell", recipientId, subjectId: porch, relation: "shelters" })}`,
          });
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          expect(decodeTalkReceipt(result.body).command).toMatchObject({
            status: "committed",
            capability: "world.command",
          });
          await settle(timelineId);
        };
        const move = async (id: string, actor: string, x: bigint, y: bigint) => {
          const input = advanceCommand(
            owner.world,
            id,
            0n,
            BigInt(
              await owner.sql(
                `SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${live}'`,
              ),
            ),
          );
          const result = await owner.submit({
            ...input,
            type: "movement.start",
            payload: {
              schemaVersion: 1,
              objectId: actor,
              destination: {
                kind: "pose",
                pose: { coordinates: [x, y], frameId: "frame-grove", frameVersion: 1 },
              },
              unitsPerSecond: 1000n,
            },
          });
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          await settle(live);
        };
        await move("visit-keeper", companion, 15000n, 8000n);
        await move("visit-companion", keeper, 15000n, 8000n);
        await move("approach-companion", keeper, 15001n, 8000n);
        await tell(live, companion, keeper, "first-hearing");
        const belief = async (timelineId: string, actor: string) =>
          JSON.parse(
            (await owner.sql(
              `SELECT json_build_object('id',event_id,'hash',payload_hash,'payload',payload) FROM clockgrove.cognitive_events WHERE timeline_id='${timelineId}' AND actor_id='${actor}' AND event_type='BeliefRevised' AND payload->'proposition'->>'subject'='${porch}' ORDER BY actor_sequence DESC LIMIT 1`,
            )) || "null",
          );
        const initial = await belief(live, keeper);
        expect(initial.payload).toMatchObject({
          confidence: 3825,
          provenance: { epistemic: "hearsay" },
        });
        // The relay uses one model call from the branch author’s grant.
        const fork = await forkFixtureWorld(owner, "relay", undefined, undefined, 1);
        const branch = fork.branchTimelineId;
        await owner.sql(
          `INSERT INTO clockgrove.world_memberships SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branch}'))).* FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`,
        );
        // A later live encounter raises the speaker's confidence after the fork.
        await move("return-to-keeper", companion, 15001n, 8000n);
        await tell(live, companion, keeper, "second-hearing");
        expect((await belief(live, keeper)).payload.confidence).toBe(3900);
        await tell(branch, keeper, companion, "relay");
        const relayed = await belief(branch, companion);
        // 3825 at the cut times the listener's 5200 basis points of trust, rounded down.
        expect(relayed?.payload).toMatchObject({
          confidence: 1989,
          provenance: { epistemic: "hearsay" },
        });
        expect(await belief(live, companion)).toBeNull();
        const pack = owner.world.source.manifest as ValidatedWorldPack;
        const policyResources = pack.policies.map(({ id, version, path }) => ({
          id,
          version,
          value: decodeResource(owner.world.source.resources[path]!, path),
        }));
        const replayScope = {
          ...liveScope,
          timelineId: branch,
          partitionId: decodeOpaqueId(
            await owner.sql(
              `SELECT partition_id FROM clockgrove.perception_cursors WHERE timeline_id='${branch}'`,
            ),
            "PartitionId",
          ),
        };
        const writer = {
          tenantId: liveScope.tenantId,
          principalId: decodeOpaqueId(`system:world:${liveScope.worldId}`, "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
        } as const;
        await withClient(owner.fixture.environment, async (client) => {
          const ports = perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), writer);
          const to = BigInt(
            await owner.sql(
              `SELECT covered_sequence FROM clockgrove.perception_cursors WHERE timeline_id='${branch}'`,
            ),
          );
          const rebuilt = await rebuildActorCognition(
            writer,
            replayScope,
            perceptionPolicyOf(policyResources)!,
            companion,
            to,
            ports,
            beliefPolicyOf(policyResources),
            relationshipPolicyOf(policyResources),
          );
          expect(rebuilt.drafts.some((draft) => draft.eventId === initial.id)).toBe(false);
          expect(rebuilt.drafts.every((draft) => draft.actorId === companion)).toBe(true);
          expect(rebuilt.drafts.find((draft) => draft.eventId === relayed.id)).toMatchObject({
            payloadHash: relayed.hash,
            payload: relayed.payload,
          });
        });
      },
      { ruleExecution: "on" },
    );
  },
  240_000,
);
