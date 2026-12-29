// test-tier: 0
// test-seconds: 1
// test-claim: A genesis tour preserves darkness and entry refusals and matches a joined visitor's first painting.
import "../src/world-commands.js";
import { decodeAnswer } from "@clockgrove/client";
import { paintingKey, paintingScene } from "@clockgrove/contracts";
import { newcomerTurns, sensesOf, visitorsOf } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { living } from "../../../packages/application/test/living-lighthouse.js";
import type { SightedRead } from "../src/visitor-looks/family.js";
import { readVisitorTurn } from "../src/visitor-turn.js";

it("projects independent newcomer turns before anyone joins the lighthouse", async () => {
  const world = await living((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) =>
      space.id === "beacon.tower" ? { ...space, dark: true } : space,
    ),
  }));
  const { policy } = world;
  const turns = [...newcomerTurns(world.state(), policy)];
  expect(turns.map((turn) => [turn.spaceId, turn.ok ? turn.answer.light : turn.code])).toEqual([
    ["beacon.hall", "daylight"],
    ["beacon.gallery", "daylight"],
    ["beacon.tower", "dark"],
    ["beacon.store", "entry-denied"],
  ]);
  const first = turns[0]!;
  if (!first.ok) throw Error(first.reason);
  expect(first.answer.inventory).toEqual([]);
  const scene = paintingScene(decodeAnswer(first.answer), ["beacon.axe-01"])!;
  expect(scene.place).toBe("Lighthouse hall");
  expect(scene.things).toContainEqual({ name: "Axe", piece: "thing:beacon.axe-01" });
  expect(scene.people).toEqual([{ name: "Keeper", kind: "inhabitant" }]);
  expect((await world.join("ada")).refusal).toBeUndefined();
  const body = world.body("ada")!;
  const state = world.state();
  const bodies = visitorsOf(state);
  const turn = await readVisitorTurn({
    state,
    visitor: { ...body, worldId: state.worldId, partitionId: state.partitionId },
    sight: {
      policy,
      anchor: body.spaceId,
      moves: body.moves ?? 0,
      possessions: bodies.held(),
      observer: { personaId: body.personaId, senses: sensesOf(bodies, body) },
    },
    person: (id: string) => ({ id, name: id, kind: "visitor" }),
  } as unknown as SightedRead);
  if (!turn.ok) throw Error(turn.reason);
  const joined = paintingScene(decodeAnswer(turn.answer), ["beacon.axe-01"])!;
  expect(await paintingKey(scene, "ink", "painter")).toBe(
    await paintingKey(joined, "ink", "painter"),
  );
});
