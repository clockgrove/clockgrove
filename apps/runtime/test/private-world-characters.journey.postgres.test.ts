// test-tier: 1
// test-seconds: 9.1
// test-claim: In a private world a character walks its routine from place to place, sees what others do near it, tells another what it learned, and that one answers who told it; replaying the world and the listener's mind from the journal gives the same with no model call.
// test-reason: Routine, perception, telling, memory and replay cross the kernel, the place's owner, its perception passes and Talk.
import {
  beliefPolicyOf,
  perceptionPolicyOf,
  rebuildActorCognition,
  relationshipPolicyOf,
} from "@clockgrove/application";
import {
  decodeEntitySelection,
  decodeOpaqueId,
  decodePrivacyCeiling,
  decodeRecordedWhy,
} from "@clockgrove/contracts";
import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { recordedGameFacts } from "../src/game-knowledge.js";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { sceneHistory } from "../src/scene-perception-history.js";
import { privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const KEEPER = "fixture.keeper";
const COMPANION = "fixture.companion";
const DEPENDENT = "fixture.dependent";
const CAN = "fixture.trash-can";
const FILE = "apps/runtime/test/private-world-characters.journey.postgres.test.ts";
const QUESTION = "Who told you about the trash can?";

// The model gateway is stubbed: words about a telling embed alike and all others apart, and the
// memory chosen for an answer is the nearest.
const vector = (axis: number) => Array.from({ length: 1536 }, (_, i) => Number(i === axis));
const embeddingGateway = (async (request: Request) => {
  const near = /testimony|told/u.test(await request.text());
  return Response.json(
    request.url.endsWith("/embedding-model")
      ? { embeddings: [vector(near ? 0 : 1)], usage: { tokens: 7 } }
      : {
          answers: { q: { type: "choice", choice: "m0" } },
          usage: { inputTokens: 20, outputTokens: 2 },
        },
  );
}) as unknown as (request: { url: string }) => Response;

it("lives, sees, tells and remembers in a private world as in a town", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(FILE, "fixture/reference", { queues: true });
  let scope: NativeWorldOwner["scope"] | undefined;
  await withNativeWorldOwner(async (town) => {
    scope = await lives(town);
  });
  // The same world's runtime again, now with a gateway for its memory index.
  await withNativeWorldOwner((town) => answersAndReplays(town, scope!), { embeddingGateway });
}, 60_000);

/** What `actor` holds in mind in the private world, oldest first. */
const mindOf =
  (town: NativeWorldOwner, { worldId }: NativeWorldOwner["scope"]) =>
  async (actor: string, where = "true") =>
    JSON.parse(
      await town.sql(
        `SELECT coalesce(json_agg(json_build_object('id',event_id,'hash',payload_hash,'payload',payload) ORDER BY actor_sequence),'[]')
          FROM clockgrove.cognitive_events WHERE world_id='${worldId}' AND actor_id='${actor}' AND ${where}`,
      ),
    ) as { id: string; hash: string; payload: Record<string, unknown> }[];

async function lives(town: NativeWorldOwner) {
  const { scope, post, act, talk } = await startPrivateWorld(town, true);
  const mind = mindOf(town, scope);

  // Three days pass. The youngest's routine takes it to the den's mouth, and later across to food.
  const stands = async () =>
    decodeEntitySelection((await post("entity", { objectId: DEPENDENT })).body).entity.pose
      .coordinates;
  const days = { maxInputs: 1024, maxEvents: 4096 };
  const places = [await stands()];
  let command = "";
  for (const targetTime of [8_727_000_000n, 8_899_300_000n]) {
    command = await act("world.advance", { targetTime, ...days });
    places.push(await stands());
  }
  expect(places).toEqual([
    ["8500", "22000"],
    ["8000", "22000"],
    ["30000", "13000"],
  ]);
  const why = decodeRecordedWhy((await post("why", { commandId: command })).body);
  expect(
    why.traces.drafts
      .filter(({ objectId }) => objectId === DEPENDENT)
      .map(({ selectedAction }) => selectedAction),
  ).toEqual([
    { kind: "seek-food", targetObjectId: "fixture.den-stash" },
    { kind: "seek-food", targetObjectId: "fixture.snack-dish" },
  ]);

  // The companion, across the garden, sees the keeper eat; the keeper learns what fed it.
  const meal = `payload->>'sourceEventType'='resource.consumed' AND payload->'perceived'->>'actorId'='${KEEPER}'`;
  expect((await mind(COMPANION, meal))[0]?.payload).toMatchObject({
    modality: "sight",
    perceived: { targetId: CAN },
    provenance: { acquisition: "direct-perception" },
  });
  const about = `event_type='BeliefRevised' AND payload->'proposition'->>'subject'='${CAN}'`;
  expect((await mind(KEEPER, about)).at(-1)?.payload).toMatchObject({
    proposition: { relation: "relieves-hunger" },
    provenance: { epistemic: "direct" },
  });
  expect(await mind(COMPANION, about)).toEqual([]);
  expect((await talk(COMPANION, QUESTION)).reply.text).toBe("I don't know.");

  // They meet, and the keeper tells it.
  await act("movement.start", {
    objectId: COMPANION,
    destination: {
      kind: "pose",
      pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [15_000n, 8_000n] },
    },
    unitsPerSecond: 1_000n,
  });
  const tell = { type: "social.tell", recipientId: COMPANION, subjectId: CAN };
  const said = `fixture:use world.command ${JSON.stringify({ ...tell, relation: "relieves-hunger" })}`;
  expect((await talk(KEEPER, said)).command).toMatchObject({ status: "committed" });
  expect((await mind(COMPANION, about)).at(-1)?.payload).toMatchObject({
    provenance: { acquisition: "testimony", epistemic: "hearsay" },
  });
  return scope;
}

async function answersAndReplays(town: NativeWorldOwner, scope: NativeWorldOwner["scope"]) {
  const { talk } = await privateWorld(town, scope);
  const here = `world_id='${scope.worldId}'`;
  // The index the runtime's queue keeps of every memory.
  await town.reconcileDispatches();
  await waitForOwnerSql(
    town.sql,
    `SELECT count(*) FROM clockgrove.cognitive_search
      LEFT JOIN clockgrove.cognitive_embeddings e USING (tenant_id,world_id,timeline_id,source_kind,source_id,revision,source_hash)
      WHERE ${here} AND e.alias IS NULL`,
    "0",
  );
  // Asked again, the companion answers from the telling, and names who told it.
  expect((await talk(COMPANION, QUESTION)).reply.text).toContain(
    `I remember: There was a conversation involving ${KEEPER}, ${COMPANION} in fixture.neighborhood (${KEEPER} told me); I believe ${CAN} relieves hunger`,
  );

  // Replay: the world's state from its birth, and the listener's whole mind, with no model call.
  const modelCalls = async () =>
    Number(
      await town.sql("SELECT count(*) FROM clockgrove.usage_events WHERE category='model_call'"),
    );
  const calls = await modelCalls();
  expect(calls).toBeGreaterThan(0);
  const replayed: Pick<NativeWorldOwner, "scope" | "sql" | "withSqlClient"> = { ...town, scope };
  expect((await expectHistoryReplayInert(replayed, modelCalls)).eventsApplied).toBeGreaterThan(0);
  const { manifest, resources } = town.world.source;
  const policies = (manifest as ValidatedWorldPack).policies.map(({ id, version, path }) => ({
    id,
    version,
    value: decodeResource(resources[path]!, path),
  }));
  const reader = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: ["public_scene", "private_cognition"],
    }),
  };
  const [place, through] = (
    await town.sql(
      `SELECT partition_id||' '||covered_sequence FROM clockgrove.perception_cursors WHERE ${here}`,
    )
  ).split(" ");
  const partition = {
    tenantId: reader.tenantId,
    worldId: decodeOpaqueId(scope.worldId, "WorldId"),
    timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(place, "PartitionId"),
    spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
  };
  await town.withSqlClient(async (client) => {
    const { facts } = await recordedGameFacts(
      client,
      partition,
      reader,
      BigInt(through!),
      perceptionPolicyOf(policies),
    );
    let prior;
    for await (const entry of sceneHistory(
      client,
      {
        ...reader,
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
      },
      partition,
      undefined,
      0n,
      BigInt(through!),
      { describe: false, cues: [] },
    )) {
      if (!entry) throw new Error("missing history");
      if (entry.kernelEvent)
        facts.record(
          entry.event.eventId,
          entry.kernelEvent,
          prior ?? entry.state,
          entry.state,
          false,
        );
      prior = entry.state;
    }
    const all = facts.view(prior!).characters.flatMap((c) => c.facts);
    const learned = all.find(
      (f) => f.actor === COMPANION && f.source === `told by ${KEEPER}` && f.words.includes(CAN),
    );
    const telling = all.find((f) => f.id === learned?.causes[0]);
    expect(telling).toMatchObject({
      actor: KEEPER,
      source: "testimony",
      said: `${CAN} relieves-hunger ${COMPANION}`,
    });
    expect(all.find((f) => f.id === telling!.causes[0])).toMatchObject({
      actor: KEEPER,
      source: "resource.consumed",
      truth: true,
    });
  });
  const rebuilt = await town.withSqlClient((client) =>
    rebuildActorCognition(
      reader,
      {
        tenantId: reader.tenantId,
        worldId: decodeOpaqueId(scope.worldId, "WorldId"),
        timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
        partitionId: decodeOpaqueId(place, "PartitionId"),
      },
      perceptionPolicyOf(policies)!,
      COMPANION,
      BigInt(through!),
      perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), reader),
      beliefPolicyOf(policies),
      relationshipPolicyOf(policies),
    ),
  );
  // A rebuild lists each page's feelings for others last, so order is left out.
  expect(rebuilt.drafts.map((draft) => `${draft.eventId} ${draft.payloadHash}`).sort()).toEqual(
    (await mindOf(town, scope)(COMPANION)).map(({ id, hash }) => `${id} ${hash}`).sort(),
  );
  expect(await modelCalls()).toBe(calls);
}
