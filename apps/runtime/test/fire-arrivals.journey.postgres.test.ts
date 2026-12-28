// test-tier: 1
// test-seconds: 43
// test-claim: Each guest hears about a fire once on arrival and again when entering a different fire’s room or sensing a new direction.
// test-reason: The guest cursor and each observer's prior position come from PostgreSQL replay.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("locates fire through an exit and tells each arriving or waiting player only new cues", async ({
  onTestFinished,
}) => {
  const wood = "beacon.axe-01";
  const start = await guestWorlds(onTestFinished);
  const options = {
    time: "play" as const,
    steadyWeather: true as const,
    decisionAndTideIntervalMs: 60_000n,
    policy: { game: { fire: true }, actLengths: { move: 0, pickup: 0 } },
    elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
    facts: [
      { subject: wood, fact: "heat", value: "burning", status: "sealed" },
      { subject: wood, fact: "material", value: "oak" },
    ],
  };
  const { call } = await start("arrivals", true, undefined, options);
  const here = "Flames cast a flickering light. You smell smoke. You hear fire crackling.";
  const through = (exit: string) =>
    `Firelight flickers through the ${exit} exit. Smoke drifts in through the ${exit} exit. You hear fire crackling through the ${exit} exit.`;
  const fire = ({ perceived }: { perceived: string[] }) =>
    perceived.filter((line) => /flicker|smoke|crackling/i.test(line));
  const a = (await call("shared_join")).value;
  const look = async (token: string) => (await call("play_look", { token })).value;
  expect(fire(a)).toEqual([here]);
  expect(fire(await look(a.token))).toEqual([]);
  const b = (await call("shared_join")).value;
  expect(fire(b)).toEqual([here]);
  expect(fire(await look(b.token))).toEqual([]);
  expect(fire(await look(a.token))).toEqual([]);
  const act = async (token: string, action: object) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome).toMatchObject({ status: "committed" });
    return value;
  };
  const north = { kind: "go", exit: "north" };
  const there = await act(b.token, north);
  expect(fire(there)).toEqual([through("south")]);
  expect(there.look.fireCues).toEqual([
    { cue: "firelight", exit: "south" },
    { cue: "smoke", exit: "south" },
    { cue: "crackling", exit: "south" },
  ]);
  expect(fire(await act(b.token, { kind: "go", exit: "south" }))).toEqual([here]);
  expect(fire(await look(a.token))).toEqual([]);
  expect(fire(await act(a.token, { kind: "carry", act: "pickup", thingId: wood }))).toEqual([]);
  expect(fire(await act(a.token, north))).toEqual([]);
  expect(fire(await look(b.token))).toEqual([through("north")]);
  expect(fire(await look(b.token))).toEqual([]);

  // A minute crosses an exposure boundary. The wood is still burning, but the
  // unchanged fire is not news to the single player in this private world.
  const solo = (await call("start_world", { entry: "one", time: "play" })).value;
  expect(fire(solo)).toEqual([here]);
  const later = await act(solo.token, { kind: "sleep", minutes: 1 });
  expect(later.look.fireCues).toEqual([
    { cue: "firelight" },
    { cue: "smoke" },
    { cue: "crackling" },
  ]);
  expect(fire(later)).toEqual([]);

  // Leave the desk burning in the hall while the axe burns in the gallery.
  const pair = await start("two-fires", true, undefined, {
    ...options,
    facts: [
      ...options.facts,
      { subject: "beacon.desk", fact: "heat", value: "burning", status: "sealed" },
      { subject: "beacon.desk", fact: "material", value: "oak" },
    ],
  });
  const carrier = (await pair.call("shared_join")).value.token;
  const walker = (await pair.call("shared_join")).value.token;
  const move = async (token: string, action: object) => {
    const { value } = await pair.call("play_act", { token, action });
    expect(value.outcome).toMatchObject({ status: "committed" });
    return fire(value);
  };
  await move(carrier, { kind: "carry", act: "pickup", thingId: wood });
  expect(await move(carrier, north)).toEqual([through("south")]);
  const read = async (token: string) => fire((await pair.call("play_look", { token })).value);
  expect(await read(walker)).toEqual([through("north")]);
  expect(await move(walker, north)).toEqual([`${here} ${through("south")}`]);
  expect(await read(walker)).toEqual([]);
  expect(await read(carrier)).toEqual([]);
});
