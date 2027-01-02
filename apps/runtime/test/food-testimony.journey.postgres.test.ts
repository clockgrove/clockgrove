// test-tier: 1
// test-seconds: 10.6
// test-claim: A resident keeps trust through a shared meal and acts on the other diner's food testimony.
// test-reason: Exercises the native Worker, perception passes and PostgreSQL journal together.

import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/food-testimony.journey.postgres.test.ts";

it("follows food testimony after arriving together at the trash can", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(FILE, "fixture/reference");
  await withNativeWorldOwner(async (owner) => {
    await owner.sql(
      `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-command','runtime:world-observe'])),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
    );
    const settle = async () => {
      const response = await owner.request(
        `/scene/perception-passes?${new URLSearchParams(owner.scope)}`,
        null,
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    };
    const submit = async (key: string, at: bigint, command?: { type: string; payload: object }) => {
      const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
      const response = await owner.submit({
        ...advanceCommand(owner.world, key, at, revision),
        ...command,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      await settle();
    };

    // Start the two residents together, just outside the can. They return for the
    // same meal on the next day, as in the fixture's food-testimony scenario.
    for (const objectId of ["fixture.companion", "fixture.keeper"]) {
      await submit(objectId, 0n, {
        type: "movement.start",
        payload: {
          schemaVersion: 1,
          objectId,
          destination: {
            kind: "pose",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [17500n, 8000n] },
          },
          unitsPerSecond: 1000n,
        },
      });
    }
    await submit("meal", 8726500000n);
    const post = (path: string, fields: object) =>
      owner.request(path, { version: 1, ...owner.scope, ...fields });
    const session = await post("/v1/runtime/conversations/create", {
      actorId: "fixture.companion",
    });
    expect(session.status, JSON.stringify(session.body)).toBe(200);
    const telling = {
      type: "social.tell",
      recipientId: "fixture.keeper",
      subjectId: "fixture.den-stash",
      relation: "relieves-hunger",
    };
    const told = await post("/v1/runtime/talk", {
      sessionId: decodeConversationSession(session.body).sessionId,
      messageId: "food",
      text: `fixture:use world.command ${JSON.stringify(telling)}`,
    });
    expect(told.status, JSON.stringify(told.body)).toBe(200);
    expect(decodeTalkReceipt(told.body).command).toMatchObject({ status: "committed" });
    await settle();
    const belief = JSON.parse(
      await owner.sql(
        `SELECT coalesce((SELECT payload FROM clockgrove.cognitive_events
      WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised'
      AND payload->'proposition'->>'subject'='fixture.den-stash' ORDER BY actor_sequence LIMIT 1)::text,'null')`,
      ),
    );
    expect(belief).toMatchObject({
      confidence: 3825,
      provenance: { acquisition: "testimony", epistemic: "hearsay" },
      proposition: {
        subject: "fixture.den-stash",
        relation: "relieves-hunger",
        object: "fixture.keeper",
      },
    });

    await submit("remove-can", 0n, {
      type: "object.retire",
      payload: { schemaVersion: 1, objectId: "fixture.trash-can", disposition: "discard" },
    });
    await submit("follow", 8726600000n);
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.decision_cognition_reads
      WHERE object_id='fixture.keeper' AND document::text LIKE '%learned:${belief.beliefId}@1%'`,
      ),
    ).toBe("1");
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.cognitive_events
      WHERE actor_id='fixture.keeper' AND event_type='PerceptionRecorded'
      AND payload->>'sourceEventType'='resource.consumed'
      AND payload->'perceived'->>'actorId'='fixture.keeper'
      AND payload->'perceived'->>'targetId'='fixture.den-stash'`,
      ),
    ).toBe("1");
  });
});
