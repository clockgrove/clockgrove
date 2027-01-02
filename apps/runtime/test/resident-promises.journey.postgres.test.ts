// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: Without models, Talk asks for a gift, its handover speaks the promised word and opens the way, and Talk remembers.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

it("asks for the hammer, says the promised word at handover and remembers without models", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-promises-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const keeper = "beacon.master",
    hammer = "beacon.hammer";
  if (!isNativeWorldOwnerChild()) {
    const fixture = await buildVisitorWorldSource(true);
    // Talk is scoped to the gallery, the membership's space.
    for (const path of ["actors/master.json", "actors/chest.json"]) {
      const actor = decodeResource(fixture.resources[path]!, path) as Json;
      actor.placement.space.id = "beacon.gallery";
      fixture.resources[path] = encodeResource(actor);
      fixture.manifest.actors.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
        fixture.resources[path],
      );
    }
    const pack = await editVisitorPolicy(fixture, (policy) => ({
      ...policy,
      livingOnly: true,
      fastenings: [
        {
          id: "beacon.gate",
          kind: "lock",
          on: { spaceId: "beacon.gallery", exit: "up" },
          withstands: 30,
        },
        {
          id: "beacon.lid",
          kind: "lock",
          on: { entityId: "beacon.chest" },
          word: "Mariner",
          withstands: 30,
        },
      ],
      entities: policy.entities.map((entity) =>
        entity.id !== keeper
          ? entity
          : {
              ...entity,
              manner: {
                promise: {
                  want: hammer,
                  ask: "Bring me the hammer and I'll open the gate.",
                  kept: "Mariner",
                  unfasten: "beacon.gate",
                },
              },
            },
      ),
    }));
    await writePack(directory, pack);
  }
  await runNativeWorldOwnerJourney(directory, async (owner) => {
    const { sql, scope } = owner;
    await sql(`UPDATE clockgrove.world_memberships SET roles=array_append(roles,'world-guest'),
 grants=ARRAY(SELECT DISTINCT unnest(grants||ARRAY['runtime:world-observe','runtime:world-command'])),
 privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
    const act = async (key: string, type: string, fields: object) => {
      const result = await owner.submit({
        ...advanceCommand(
          owner.world,
          key,
          0n,
          BigInt(await sql("SELECT revision FROM clockgrove.partition_states")),
        ),
        type,
        payload: { schemaVersion: 1, ...fields },
      });
      expect(result.status, key + JSON.stringify(result.body)).toBe(200);
      expect(JSON.stringify(result.body)).not.toContain("keptPromise");
    };
    const talk = async (messageId: string) => {
      const result = await owner.request("/v1/runtime/guests/talk", {
        version: 1,
        ...scope,
        actorId: keeper,
        messageId,
        text: "What do you need?",
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return (result.body as { reply: { text: string } }).reply.text;
    };
    await act("join", "visitor.join", { name: "Ada" });
    await act("take", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } });
    await act("carry", "visitor.move", { exit: "north" });
    expect(await talk("before")).toBe("Bring me the hammer and I'll open the gate.");
    await act("gift", "visitor.mobility", {
      action: {
        kind: "give",
        objectId: hammer,
        recipient: { kind: "character", objectId: keeper },
      },
    });
    expect(
      await sql(
        `SELECT string_agg(event_type,',' ORDER BY partition_sequence) FROM clockgrove.events WHERE command_id='gift' AND event_type IN ('visitor.mobility','VisitorSpeech','fastenings.opened')`,
      ),
    ).toBe("visitor.mobility,VisitorSpeech,fastenings.opened");
    expect(
      await sql(
        `SELECT payload->>'speakerActorId',payload->>'text' FROM clockgrove.events WHERE command_id='gift' AND event_type='VisitorSpeech'`,
      ),
    ).toBe("beacon.master|Mariner");
    const opening = await sql(
      `SELECT payload->'kernelEvent' FROM clockgrove.events WHERE command_id='gift' AND event_type='fastenings.opened'`,
    );
    expect(decodeCanonicalNode(JSON.parse(opening))).toMatchObject({
      payload: { ids: ["beacon.lid", "beacon.gate"] },
    });
    expect(await talk("after")).toBe("Mariner");
    await act("through", "visitor.move", { exit: "up" });
    await expectHistoryReplayInert(owner);
  });
});
