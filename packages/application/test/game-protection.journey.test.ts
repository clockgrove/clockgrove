// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A delivery prize, a needed lamp and an authored prop survive weather, fire and blows unless opted out.
import { expect, it } from "vitest";
import { stepElements } from "../../kernel/src/elements.js";
import { materialScene, worldElementRules } from "../../kernel/src/world/elements.js";
import { chairInputs, chairSource } from "../../simulator/test/damage-inputs.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { living } from "./living-lighthouse.js";

it("protects the delivery, route light and named prop unless opted out", async () => {
  const prize = "beacon.chair",
    lamp = "beacon.chest",
    prop = "beacon.desk";
  for (const optOut of [false, true]) {
    const source = await chairSource({ fire: true }, [
      { subject: prize, fact: "heat", status: "confirmed", value: "burning" },
    ]);
    source.manifest.elementClasses = ["oak", "pine", "wicker"].map((material) => ({
      material,
      class: "wood",
      status: "confirmed",
    }));
    const world = await living(
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        mobility: {
          ...policy.mobility!,
          archetypes: policy.mobility!.archetypes.map((kind) =>
            kind.id === "beacon.chair-kind" ? { ...kind, mobility: "world" } : kind,
          ),
        },
        spaces: policy.spaces.map((s) => (s.id === "beacon.gallery" ? { ...s, dark: true } : s)),
        entities: policy.entities.map((e) => ({
          ...e,
          ...(e.id === lamp && { light: { flame: true, heat: true } }),
          ...(e.id === prop && { protected: true }),
          ...(optOut && (e.id === lamp || e.id === prize) && { protected: false }),
        })),
        games: [
          {
            id: "home",
            name: "Return",
            about: "Bring it home.",
            players: { min: 1, max: 2 },
            start: { on: "world" },
            endings: [
              {
                id: "home",
                name: "Home",
                how: "Bring it home.",
                says: "Home.",
                result: "win",
                when: {
                  is: "all",
                  of: [
                    { is: "player-in", space: "beacon.gallery" },
                    { is: "player-holds", thing: prize },
                  ],
                },
              },
            ],
          },
        ],
      })),
    );
    const state = world.state(),
      elements = state.elements!;
    expect(elements.things[prize]?.heat).toBe(optOut ? "burning" : "hot");
    const step = stepElements(
      worldElementRules(elements),
      elements,
      materialScene(state, "", () => false),
      undefined,
      { rain: true, sun: false, chill: "freezing" },
    );
    if (!step.ok) throw Error(step.code);
    expect(step.elements.things[prop]).toEqual({ heat: "cold", wetness: "dry" });
    expect(step.elements.things[lamp]).toEqual(
      optOut ? { heat: "frozen", wetness: "damp" } : { heat: "cold", wetness: "dry" },
    );
    if (!optOut) expect(step.elements.things[prize]).toEqual({ heat: "hot", wetness: "dry" });
    await world.join("ada");
    expect((await world.play(["ada", chairInputs[0]])).refusal).toBeUndefined();
    const hit = await world.act("ada", "visitor.use", { action: chairInputs[1] });
    expect(hit.code).toBe(optOut ? undefined : "sealed");
    expect(world.thing(prize)?.damage?.step).toBe(optOut ? "cracked" : undefined);
  }
});
