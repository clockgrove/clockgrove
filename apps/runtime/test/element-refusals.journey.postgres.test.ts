// test-tier: 1
// test-seconds: 35
// test-claim: Visible lights, holders and heat sources give specific refusals without spending play time.
// test-reason: Guest actions and the stored play clocks cross Workers and PostgreSQL in both world modes.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("refuses unchanged lights, ineffective contacts and uncarried sources without advancing play", async ({
  onTestFinished,
}) => {
  const lamp = "beacon.hammer";
  const cup = "beacon.axe-01";
  const desk = "beacon.desk";
  const { call, fixture, world } = await (await guestWorlds(onTestFinished))(
    "refusals",
    true,
    undefined,
    {
      time: "play",
      // Keep the whole sequence within one exposure so weather cannot change the target.
      decisionAndTideIntervalMs: 3_600_000n,
      steadyWeather: true,
      policy: ({ entities }) => ({
        entities: entities.map((item) =>
          item.id === lamp ? { ...item, light: { flame: true, heat: true } } : item,
        ),
      }),
      elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
      facts: [
        { subject: cup, fact: "capacity", value: 1 },
        { subject: desk, fact: "heat", value: "cold", status: "sealed" },
        { subject: desk, fact: "material", value: "oak" },
      ],
    },
  );
  const sql = truthOf(fixture as never);
  for (const privatePlay of [false, true]) {
    const player = privatePlay
      ? (await call("start_world", { entry: "one", time: "play" })).value
      : (await call("shared_join")).value;
    const worldId = privatePlay ? player.world.worldId : world.scope.worldId;
    const clock = async () =>
      BigInt(
        await sql(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${worldId}'`,
        ),
      );
    const act = async (action: object) =>
      (await call("play_act", { token: player.token, action })).value.outcome;
    const refused = async (action: object, code: string, reason: string) => {
      const before = await clock();
      expect(await act(action), JSON.stringify(action)).toMatchObject({
        status: "refused",
        code,
        reason,
      });
      expect(await clock()).toBe(before);
    };
    const hold = { kind: "hold", objectId: lamp, targetId: desk };
    const pour = { kind: "pour", objectId: cup };
    const light = { kind: "light", target: lamp };
    const out = { kind: "extinguish", target: lamp };
    await refused(out, "light-unchanged", "It is already out.");
    for (const action of [hold, pour])
      await refused(action, "not-carried", "You are not carrying that.");
    const start = await clock();
    for (const thingId of [lamp, cup])
      expect(await act({ kind: "carry", act: "pickup", thingId })).toMatchObject({
        status: "committed",
      });
    expect(await clock()).toBeGreaterThan(start);
    await refused(pour, "empty", "That holder is empty.");
    await refused({ kind: "pour", objectId: lamp }, "not-a-holder", "That cannot hold anything.");
    await refused(hold, "no-effect", "That will not heat it.");
    expect(await act(light)).toMatchObject({ status: "committed" });
    await refused(light, "light-unchanged", "It is already lit.");
    await refused(hold, "no-effect", "That will not heat it.");
    expect(await act(out)).toMatchObject({ status: "committed" });
    await refused(out, "light-unchanged", "It is already out.");
  }
});
