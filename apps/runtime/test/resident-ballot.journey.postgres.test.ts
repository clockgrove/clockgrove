// test-tier: 1
// test-reason: Starts a database
// test-seconds: 12
// test-claim: Talk explains a resident's autonomous ballot in the pack's own words after settlement and replay.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

it("explains a settled resident ballot without a model", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-ballot-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const keeper = "beacon.master";
  if (!isNativeWorldOwnerChild()) {
    const fixture = await buildVisitorWorldSource(true);
    // Talk is scoped to the gallery, the membership's space.
    for (const path of ["actors/master.json"]) {
      const actor = decodeResource(fixture.resources[path]!, path) as Json;
      actor.placement.space.id = "beacon.gallery";
      fixture.resources[path] = encodeResource(actor);
      fixture.manifest.actors.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
        fixture.resources[path],
      );
    }
    const pack = await editVisitorPolicy(fixture, (policy) => ({
      ...policy,
      commons: {
        quorum: 1,
        voters: [{ residentId: keeper, work: ["galley"], weights: {}, proposeAt: 2 }],
        settings: [
          {
            kind: "choice",
            id: "course",
            name: "Course",
            initial: "mars",
            options: [
              { id: "mars", label: "Mars" },
              {
                id: "venus",
                label: "Venus",
                effects: [
                  {
                    kind: "work",
                    target: "galley",
                    amount: 2,
                    reason: "Fresh fruit for the galley.",
                  },
                ],
              },
            ],
          },
        ],
      },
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
    };
    const talk = async (messageId: string) => {
      const result = await owner.request("/v1/runtime/guests/talk", {
        version: 1,
        ...scope,
        actorId: keeper,
        messageId,
        text: "How did you vote and why?",
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return (result.body as { reply: { text: string } }).reply.text;
    };
    const now = BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states"));
    await act("ballot", "world.advance", { targetTime: now + 1n, maxInputs: 64, maxEvents: 256 });
    await act("join", "visitor.join", { name: "Ada" });
    await act("carry", "visitor.move", { exit: "north" });
    expect(await talk("after")).toBe(
      "I proposed and voted yes on Course — Venus. Fresh fruit for the galley.",
    );
    await expectHistoryReplayInert(owner);
  });
});
