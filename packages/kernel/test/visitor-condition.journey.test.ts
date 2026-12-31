// test-tier: 0
// test-seconds: 1
// test-claim: Looking and examining agree on ash, cracks and fire across visible placements.
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { emptyVisitorSenses, examineThing, livingLook, lookAsVisitor } from "../src/index.js";
import type { InstalledMap } from "../src/visitor/possessions.js";
import { initialWorldElements } from "../src/world/elements.js";
import { environmentWorld, GOLDEN_SPEC } from "./environment.scenario.js";

const spaceId = "zone" as SpaceId;
const personaId = "ann" as WorldPersonaId;
const lamp = "lamp" as ObjectId;
const ids = ["chest", lamp, "chair", "stool", "torch"];
const label = (id: string) => ({ id, name: id, description: "Painted " + id + "." });
const policy: InstalledMap = {
  entrySpaceId: spaceId,
  spaceDefinitions: [{ id: spaceId, parent: null, version: 1 }],
  spaces: [{ ...label(spaceId), exits: [] }],
  entities: ids.map((id) => ({
    ...label(id),
    ...((id === lamp || id === "torch") && { light: { flame: true, heat: true } }),
  })),
  mobility: {
    acceptsGifts: [],
    archetypes: [{ id: "reference.weather", mobility: "world", container: { open: true } }],
    bindings: [],
  },
};
const observer = {
  spaceId,
  personaId,
  senses: { ...emptyVisitorSenses, burning: ["torch" as ObjectId] },
};

async function play(placement: "loose" | "held" | "inside") {
  const base = await environmentWorld({ ...GOLDEN_SPEC, actors: ids.map((id) => [id, null]) });
  const elements = initialWorldElements(
    {
      entities: policy.entities,
      fire: true,
      facts: [lamp, "stool"].map((subject) => ({
        subject,
        fact: "heat",
        value: "burning",
        status: "confirmed",
      })),
    },
    0n,
    base.template.pack.pack.policy.decisionIntervalMs,
  )!;
  const state = createWorldState({
    ...base.state,
    elements: {
      ...elements,
      things: {
        lamp: { ash: true, heat: "charred", wetness: "dry" },
        stool: { heat: "burning", wetness: "dry" },
      },
    },
    entities: base.state.entities.map(({ actor: needs, ...thing }) => ({
      ...thing,
      ...((thing.objectId === lamp || thing.objectId === "torch") && {
        resource: { kind: "oil", quantity: 1, capacity: 2 },
      }),
      ...(thing.objectId === "torch" && { burning: true as const }),
      ...(thing.objectId === "chair" && {
        damage: { cause: "blow", step: "cracked" as const },
        useCondition: { mark: 2 as const },
      }),
      containment: {
        kind: "object" as const,
        capacity: 2,
        ...(placement === "inside" &&
          [lamp, "chair"].includes(thing.objectId) && { containerId: "chest" as ObjectId }),
      },
    })),
  });
  const possessions =
    placement === "held"
      ? [lamp, "chair" as ObjectId].map((objectId) => ({
          objectId,
          holder: { kind: "persona" as const, personaId },
        }))
      : [];
  const view = lookAsVisitor(policy, spaceId, state, possessions, observer);
  if (!view.ok) throw Error(view.reason);
  const scene = livingLook({
    state,
    view,
    sight: { policy, possessions, observer, anchor: spaceId },
  });
  const shown = placement === "held" ? scene.carried : scene.view.entities;
  function examine(id: string) {
    const answer = examineThing(policy, { state, possessions }, observer, id, "look");
    if (!answer.ok) throw Error(answer.reason);
    return answer.examined;
  }
  return { shown, examine, lightLeft: scene.lighting.lightLeft };
}

it.each(["loose", "held", "inside"] as const)(
  "shows ash and a crack instead of a mark when %s",
  async (placement) => {
    const { shown, examine, lightLeft } = await play(placement);
    expect(lightLeft).toEqual({ id: "torch", name: "torch", left: 1, capacity: 2 });
    for (const [id, description, value] of [
      [lamp, "It has burned to dry ash.", "ash"],
      ["chair", "Painted chair. It is cracked.", "cracked"],
    ] as const) {
      const item = shown.find((thing) => thing.id === id);
      expect.soft(item).toEqual({
        id,
        name: id,
        description,
        ...(placement === "inside" && { container: { id: "chest", name: "chest" } }),
      });
      expect
        .soft(
          examine(id)
            .facts.filter((f) => f.fact === "condition")
            .map((f) => f.value),
        )
        .toEqual([value]);
    }
  },
);

it("tells a lamp flame and a burning stool once each", async () => {
  const { shown, examine } = await play("loose");
  for (const id of ["torch", "stool"]) {
    expect(shown.find((thing) => thing.id === id)?.lit).toBe(true);
    const { facts, text } = examine(id);
    expect(text).toBe("Painted " + id + ". It is burning.");
    expect(facts.filter((f) => f.fact === "condition")).toEqual([
      { fact: "condition", value: "burning", senses: ["sight"], words: "It is burning." },
    ]);
  }
});
