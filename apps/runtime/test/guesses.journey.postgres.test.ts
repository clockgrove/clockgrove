// test-tier: 1
// test-seconds: 9.4
// test-claim: A hosted resident guesses from what it saw and what it was told, answers and acts on
//   the guess, and passes it on; a branch guesses from what it inherited, and each mind rebuilt from
//   the journal is the stored one, also when a ground had faded before the guess
// test-reason: The perception pass, PostgreSQL, Talk, a fork and the journal rebuild must agree.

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
import { consolidate } from "./world-owner/field-guide-writer.js";
import { forkFixtureWorld, prepareFixtureCognition } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/guesses.journey.postgres.test.ts";
const KEEPER = "fixture.keeper";
const COMPANION = "fixture.companion";
const DISH = "fixture.snack-dish";
const HOLLOW = "fixture.cedar-hollow";
const START = 8_640_000_000n;

it.skipIf(isNativeWorldOwnerChild())(
  "guesses in a hosted world and on its branch",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference+guesses", { timeoutMs: 180_000 }),
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "stores, says, acts on and rebuilds a guess",
  () => withNativeWorldOwner(guesses, { ruleExecution: "on" }),
  180_000,
);

/** What `actor` believes of where the dish is on one timeline, oldest first. */
const dishOf = async (owner: NativeWorldOwner, timelineId: string, actor: string) =>
  JSON.parse(
    await owner.sql(
      `SELECT coalesce(json_agg(payload ORDER BY actor_sequence),'[]') FROM clockgrove.cognitive_events
        WHERE timeline_id='${timelineId}' AND actor_id='${actor}' AND event_type='BeliefRevised'
          AND payload->'proposition'->>'subject'='${DISH}' AND payload->'proposition'->>'relation'='is-at'`,
    ),
  );

async function rebuiltAsStored(owner: NativeWorldOwner, timelineId: string, actor: string) {
  const scope = decodeBrowserScope({ ...owner.scope, timelineId });
  const { manifest, resources } = owner.world.source;
  const policies = (manifest as ValidatedWorldPack).policies.map(({ id, version, path }) => ({
    id,
    version,
    value: decodeResource(resources[path]!, path),
  }));
  const reader = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
  } as const;
  const [partition, through] = (
    await owner.sql(
      `SELECT partition_id||' '||covered_sequence FROM clockgrove.perception_cursors WHERE timeline_id='${timelineId}'`,
    )
  ).split(" ");
  const { drafts } = await withClient(owner.fixture.environment, (client) =>
    rebuildActorCognition(
      reader,
      { ...scope, partitionId: decodeOpaqueId(partition, "PartitionId") },
      perceptionPolicyOf(policies)!,
      actor,
      BigInt(through!),
      perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), reader),
      beliefPolicyOf(policies),
      relationshipPolicyOf(policies),
    ),
  );
  const stored = JSON.parse(
    await owner.sql(
      `SELECT json_agg(json_build_array(event_id, payload_hash) ORDER BY actor_sequence) FROM clockgrove.cognitive_events
        WHERE timeline_id='${timelineId}' AND actor_id='${actor}' AND event_type='BeliefRevised'`,
    ),
  );
  const rebuilt = drafts
    .filter(({ type }) => type === "BeliefRevised")
    .map(({ eventId, payloadHash }) => [eventId, payloadHash]);
  // A branch's rebuild starts with what it inherited, which its own rows leave out.
  expect(rebuilt.slice(-stored.length)).toEqual(stored);
}

async function guesses(owner: NativeWorldOwner) {
  const live = owner.scope.timelineId;
  const meal = await prepareFixtureCognition(owner);
  const post = (timelineId: string, path: string, fields: object) =>
    owner.request(path, { version: 1, ...owner.scope, timelineId, ...fields });
  const settle = async (timelineId: string) => {
    const query = new URLSearchParams({ ...owner.scope, timelineId });
    await owner.request(`/scene/rule-passes?${query}`, null);
    await owner.request(`/scene/perception-passes?${query}`, null);
  };
  const talk = async (timelineId: string, actorId: string, messageId: string, text: string) => {
    const session = await post(timelineId, "/v1/runtime/conversations/create", { actorId });
    const { sessionId } = decodeConversationSession(session.body);
    const said = await post(timelineId, "/v1/runtime/talk", { sessionId, messageId, text });
    expect(said.status, JSON.stringify(said.body)).toBe(200);
    await settle(timelineId);
    return decodeTalkReceipt(said.body);
  };
  const tell = async (timelineId: string, from: string, id: string, telling: object) => {
    const text = `fixture:use world.command ${JSON.stringify({ type: "social.tell", ...telling })}`;
    expect((await talk(timelineId, from, id, text)).command).toMatchObject({ status: "committed" });
  };
  const dry = { recipientId: KEEPER, subjectId: HOLLOW, relation: "shelters" };

  // It ate of the dish before the fork, and is told of the hollow after it, on each side apart.
  const fork = await forkFixtureWorld(owner, "guess", undefined, undefined, 2);
  const branch = fork.branchTimelineId;
  await owner.sql(
    `INSERT INTO clockgrove.world_memberships SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branch}'))).* FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`,
  );
  expect(await dishOf(owner, live, KEEPER)).toEqual([]);
  // In the live world alone a quiet day fades the meal, by 1000, before it hears of the hollow.
  await consolidate(owner, KEEPER, undefined, 86_400_000);
  for (const timelineId of [live, branch]) {
    const [confidence, revision] = timelineId === live ? [3900, 2] : [4500, 1];
    await tell(timelineId, COMPANION, `dry-${timelineId}`, dry);
    const [guess, ...more] = await dishOf(owner, timelineId, KEEPER);
    expect(more).toEqual([]);
    expect(guess).toMatchObject({
      proposition: { subject: DISH, relation: "is-at", object: HOLLOW },
      // Six tenths of the 7500 that a meal and a trusted word are each worth, or of the faded 6500.
      confidence,
      status: "active",
      provenance: { acquisition: "inference", epistemic: "inferred", modelVersion: "none" },
      guess: {
        source: "guessed",
        ruleId: "kept-in-the-dry",
        from: [{ beliefId: meal.beliefId, revision }, { revision: 1 }],
      },
    });
  }

  // On the branch it passes the guess on, for no more than it is worth to itself.
  await tell(branch, KEEPER, "relay", {
    recipientId: COMPANION,
    subjectId: DISH,
    relation: "is-at",
    placeId: HOLLOW,
  });
  expect(await dishOf(owner, branch, COMPANION)).toMatchObject([
    { confidence: 4500, provenance: { epistemic: "hearsay" } },
  ]);
  for (const actor of [KEEPER, COMPANION]) await rebuiltAsStored(owner, branch, actor);

  // In the live world it answers with the guess, goes there at its next decision, and is wrong.
  const { reply } = await talk(live, KEEPER, "ask", "Is it at the hollow?");
  // Neither thing has a name here, so the words say "it" and only the source says which.
  expect(reply.text).toContain("I believe it is at it (active, confidence 3900)");
  // It names both beliefs it came from, one of them faded since and the other told, and no more.
  const source = reply.grounding?.sources?.find(({ how }) => how.way === "guessed");
  expect(source?.claim).toContain("it is at it");
  expect(source?.how).toEqual({
    way: "guessed",
    from: [
      { text: `${DISH} relieves-hunger ${KEEPER}`, how: { way: "saw" } },
      { text: `${HOLLOW} shelters ${KEEPER}`, how: { way: "told", tellerId: COMPANION } },
    ],
  });
  const at = START + 86_460_000n;
  const bounds = { maxInputs: 1024, maxEvents: 4096 };
  const advanced = await owner.submit(advanceCommand(owner.world, "next-day", at, null, bounds));
  expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
  await settle(live);
  const [act] = JSON.parse(
    await owner.sql(
      `SELECT coalesce(json_agg(event_id ORDER BY partition_sequence),'[]') FROM clockgrove.events
        WHERE timeline_id='${live}' AND event_type='belief.acted'`,
    ),
  );
  const why = await post(live, "/v1/runtime/decision-cognition", { eventId: act });
  expect(why.body).toMatchObject({
    status: "available",
    objectId: KEEPER,
    revisions: [{ payload: { guess: { ruleId: "kept-in-the-dry" }, confidence: 3900 } }],
  });
  expect((await dishOf(owner, live, KEEPER)).at(-1)).toMatchObject({
    proposition: { object: HOLLOW },
    status: "contradicted",
    provenance: { epistemic: "direct" },
  });
  await rebuiltAsStored(owner, live, KEEPER);
}
