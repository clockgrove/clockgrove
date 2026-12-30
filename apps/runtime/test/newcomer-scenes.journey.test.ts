// test-tier: 1 (30s)
// test-reason: Starts a world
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
  const scene = paintingScene(decodeAnswer(first.answer), ["beacon.axe-01"], "shipped")!;
  expect(scene.place).toBe("Lighthouse hall");
  expect(scene.things).toContainEqual({ name: "Axe", piece: "thing:beacon.axe-01" });
  expect(scene.people).toEqual([{ name: "Keeper", kind: "inhabitant" }]);
  expect((await world.join("ada")).refusal).toBeUndefined();
  async function currentLook() {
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
    return decodeAnswer(turn.answer);
  }
  const key = (view: typeof scene) => paintingKey(view, "ink", "painter");
  expect(await key(scene)).toBe(
    await key(paintingScene(await currentLook(), ["beacon.axe-01"], "shipped")!),
  );
  expect((await world.act("ada", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  const gallery = turns[1]!;
  if (!gallery.ok) throw Error(gallery.reason);
  const arrival = await currentLook();
  expect(paintingScene(arrival)?.ways).toEqual(["Lighthouse hall", "up"]);
  const shipped = paintingScene(decodeAnswer(gallery.answer), [], "shipped")!;
  expect(shipped.ways).toEqual(["south", "up"]);
  expect(await key(paintingScene(arrival, [], "shipped")!)).toBe(await key(shipped));
});
