// test-tier: 1
// test-seconds: 20
// test-claim: The pilot's episodes name the seated keeper who lights and douses wood and closes the lamp's lid.
// test-reason: A resident's acts run inside another player's journal command.
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { chest, desk, lamp, lid, witness } from "./resident-witness.js";

it("names the keeper acting during another player's pass", (ctx) =>
  witness(
    ctx,
    async ({ manifest, resources }) => {
      const path = "actors/pilot.json";
      const pilot = decodeResource(resources[path]!, path) as Json;
      pilot.placement.space.id = "beacon.hall";
      resources[path] = encodeResource(pilot);
      manifest.actors.find((a: Json) => a.path === path).sha256 = await sha256Hex(resources[path]);
      const jug = "beacon.axe-01";
      manifest.elementClasses = [{ material: "oak", class: "wood", status: "confirmed" }];
      manifest.facts = [
        [jug, "amount", 1],
        [jug, "capacity", 1],
        [jug, "holds", "water"],
        [desk, "material", "oak"],
      ].map(([subject, fact, value]) => ({ subject, fact, value, status: "confirmed" }));
      const acts = ["take", "hold", "pour", "placeInContainer", "fasten"];
      return {
        game: { fire: true },
        fastenings: [lid],
        steppedOutBody: "out",
        games: [
          {
            id: "fire",
            name: "Fire",
            about: "Carry the lamp.",
            start: { on: "players" },
            players: { min: 2, max: 2 },
            turns: {
              pieces: [lamp, jug, desk, chest],
              acts,
              leaveOnExit: false,
              characters: [
                {
                  actorId: "beacon.master",
                  fallback: acts,
                  moves: [
                    ...[lamp, jug].map((objectId) => ({
                      type: "visitor.mobility",
                      payload: { action: { kind: "pickup", objectId } },
                    })),
                    {
                      type: "visitor.commons",
                      payload: { action: { kind: "hold", objectId: lamp, targetId: desk } },
                    },
                    {
                      type: "visitor.commons",
                      payload: { action: { kind: "pour", objectId: jug, into: desk } },
                    },
                    {
                      type: "visitor.mobility",
                      payload: {
                        action: { kind: "placeInContainer", objectId: lamp, containerId: chest },
                      },
                    },
                    { type: "visitor.fasten", payload: { target: chest } },
                  ],
                },
              ],
              phases: [{ id: "play", rule: "ordered", end: { count: 6 } }],
            },
            endings: [
              {
                id: "won",
                name: "Won",
                how: "Go north.",
                says: "Done.",
                when: { is: "player-in", space: "beacon.gallery" },
                result: "win",
              },
            ],
          },
        ],
      };
    },
    async ({ light, act, memories, sql }) => {
      await light();
      await act("start", "visitor.commons", { action: { kind: "game-start", game: "fire" } });
      await act("pass", "visitor.commons", { action: { kind: "game-pass", gameId: "game-1" } });
      const seen = (await memories("lightAction")).filter(
        ([who, key]) => who === "beacon.pilot" && key === "pass",
      );
      expect(
        seen,
        await sql(
          "SELECT string_agg(event_type||coalesce(payload#>>'{fact,act,kind}',payload->>'kind',''),',' ORDER BY journal_position) FROM clockgrove.events WHERE command_id='pass'",
        ),
      ).toEqual(
        [
          ["light", desk],
          ["put out", desk],
          ["cover", lamp],
        ].map(([act, target]) => ["beacon.pilot", "pass", act, target, "beacon.master"]),
      );
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id='beacon.pilot' AND command_id='pass' AND payload#>>'{perceived,lightActor}'='resident'",
        ),
      ).toBe("3");
    },
  ));
