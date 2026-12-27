// test-tier: 0
// test-seconds: 2
// test-claim: Authored damage spills contents, leaves pieces and agrees with examination and repair.
import { expect, it } from "vitest";
import { chairInputs, chairSource } from "../../simulator/test/damage-inputs.js";
import { living } from "./living-lighthouse.js";

const toolId = "beacon.hammer";
const strike = (targetId: string) => ({ use: "strike", toolId, targetId });

it("leaves the same glass and loose contents after an authored break or a blow", async () => {
  const targetId = "beacon.glass";
  const child = "beacon.axe-01";
  const source = await chairSource({});
  for (const authored of [false, true]) {
    const world = await living(source);
    await world.join("ada");
    await world.play(["ada", chairInputs[0]]);
    const { objectId, pose, spaceId } = world.thing(targetId)!;
    world.set((state) => ({
      ...state,
      entities: state.entities.map((t) =>
        t.objectId === child
          ? { ...t, spaceId, pose, containment: { ...t.containment!, containerId: objectId } }
          : t,
      ),
    }));
    const broke = await world.act(
      "ada",
      "visitor.use",
      authored ? strike(targetId) : { action: { kind: "hit", toolId, targetId } },
    );
    expect(broke.refusal).toBeUndefined();
    expect(world.thing(targetId)).toBeUndefined();
    expect(
      ["piece-1", "piece-2", "heap"].map(
        (part) => world.thing(targetId + "." + part)?.physics?.mass,
      ),
    ).toEqual([80, 80, 40]);
    expect(world.thing(child)).toMatchObject({ pose, spaceId });
    expect(world.thing(child)?.containment?.containerId).toBeUndefined();
  }
});

it("shows the worse injury and mends from it even after an earlier repair", async () => {
  const world = await living(await chairSource({}));
  await world.join("ada");
  await world.play(["ada", chairInputs[0]]);
  const targetId = "beacon.desk";
  for (const [value, materialId] of [
    ["cracked", "beacon.chair"],
    ["marked", "beacon.chest"],
  ] as const) {
    expect((await world.act("ada", "visitor.use", strike(targetId))).refusal).toBeUndefined();
    expect(world.thing(targetId)?.useCondition?.mark).toBe(3);
    const seen = await world.act("ada", "visitor.examine", { target: targetId });
    expect(seen.examined?.facts.filter((f) => f.fact === "condition").map((f) => f.value)).toEqual([
      value,
    ]);
    const mend = await world.act("ada", "visitor.use", {
      action: { kind: "mend", toolId, targetId, materialId },
    });
    expect(mend.refusal).toBeUndefined();
    expect(world.thing(targetId)?.damage?.step).toBe("whole");
    expect(world.thing(targetId)?.useCondition?.mark).toBeUndefined();
  }
});
