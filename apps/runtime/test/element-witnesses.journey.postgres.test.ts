// test-tier: 1
// test-seconds: 45
// test-claim: Witnesses see room light change, individual broken pieces burn and exposed things freeze. Only the holder feels warming.
// test-reason: Two guest cursors replay the same physical changes through PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("witnesses the last light, a burning fragment and the effects of sun and cold", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const hammer = "beacon.hammer",
    jug = "beacon.axe-01",
    chair = "beacon.chair",
    desk = "beacon.desk";
  const { call } = await start("pieces", true, undefined, {
    time: "play",
    steadyWeather: true,
    decisionAndTideIntervalMs: 60000n,
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      fire: true,
      actLengths: { pickup: 0, pour: 0, light: 0, hold: 0 },
      spaces: spaces.map((room) => (room.id === "beacon.hall" ? { ...room, dark: true } : room)),
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
    }),
    elementClasses: [{ material: "wood", class: "wood", status: "confirmed" }],
    facts: [
      { subject: jug, fact: "amount", value: 1 },
      { subject: jug, fact: "capacity", value: 1 },
      { subject: jug, fact: "holds", value: "water" },
      { subject: chair, fact: "heat", value: "burning" },
      { subject: chair, fact: "material", value: "wood" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 3000 },
      { subject: hammer, fact: "material", value: "iron" },
    ],
  });
  const actor = (await call("shared_join")).value;
  const witness = (await call("shared_join")).value.token;
  const who = "Guest " + actor.personaId.slice(14, 20);
  const look = async () => (await call("play_look", { token: witness })).value.perceived;
  const play = async (action: object) => {
    const token = actor.token;
    let { value } = await call("play_act", { token, action });
    if (value.outcome?.confirm)
      value = (
        await call("play_act", { token, action: { ...action, confirm: value.outcome.confirm } })
      ).value;
    expect(value.outcome, JSON.stringify([action, value.outcome ?? value.error])).toMatchObject({
      status: "committed",
    });
  };
  const pickup = (thingId: string) => ({ kind: "carry", act: "pickup", thingId });
  await play(pickup(hammer));
  await play(pickup(jug));
  await play({ kind: "pour", objectId: jug, into: chair });
  const dark = await look();
  expect(dark).toContain("1 measure of water spilled onto Chair. It is dark here now.");
  expect(dark.join(" ").match(/It is dark here now\./g)).toHaveLength(1);
  await play({ kind: "light", target: hammer });
  const hit = { kind: "hit", toolId: hammer, targetId: desk };
  await play(hit);
  await play(hit);
  await play({ kind: "hold", objectId: hammer, targetId: desk + ".piece-1" });
  expect(await look()).toContain(who + " lights board.");
  // The board is the only remaining light when it burns through.
  await play({ kind: "extinguish", target: hammer });
  await call("shared_sleep", { token: witness, allowSkip: true });
  await play({ kind: "sleep", minutes: 3 });
  expect(await look()).toContain("board burned to ash.");

  const sky = await start("sunlight", true, undefined, {
    time: "play",
    steadyWeather: true,
    decisionAndTideIntervalMs: 60000n,
    policy: () => ({ actLengths: { pickup: 0 } }),
    behavior: {
      environment: {
        schemaVersion: 1,
        dayLengthMs: 86400000n,
        phases: [{ name: "day", startMs: 0n, lightBand: "bright", drying: true }],
        wetThreshold: 3000,
        discomfortThreshold: 6000,
        weatherSegments: [
          { durationMs: 180000n, rainIntensity: 0, temperatureBand: "mild" },
          {
            durationMs: 240000n,
            rainIntensity: 0,
            temperatureBand: "freezing",
            chills: "freezing",
          },
        ],
      },
    },
    elementClasses: [{ material: "wood", class: "wood", status: "confirmed" }],
    facts: [
      { subject: hammer, fact: "material", value: "wood" },
      { subject: hammer, fact: "wetness", value: "soaked" },
    ],
  });
  const token = (await sky.call("shared_join")).value.token;
  const other = (await sky.call("shared_join")).value.token;
  const act = async (action: object) => (await sky.call("play_act", { token, action })).value;
  await sky.call("shared_sleep", { token: other, allowSkip: true });
  await act(pickup(hammer));
  const elapsed = await act({ kind: "sleep", minutes: 3 });
  expect(elapsed.perceived, JSON.stringify([elapsed.outcome, elapsed.look?.elementFacts])).toEqual(
    expect.arrayContaining([
      "The sun dried Hammer a little.",
      "The sun warmed Hammer.",
      "Hammer cooled in the cold air.",
      "Hammer froze in the cold.",
    ]),
  );
  const seen = (await sky.call("play_look", { token: other })).value.perceived;
  expect(seen).toEqual(
    expect.arrayContaining(["The sun dried Hammer a little.", "Hammer froze in the cold."]),
  );
  expect(seen.join(" ")).not.toMatch(/warmed|cooled/);
});
