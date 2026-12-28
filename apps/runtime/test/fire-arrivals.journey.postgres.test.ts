// test-tier: 1
// test-seconds: 15
// test-claim: Each guest hears about a fire once on arrival and again only when its direction changes.
// test-reason: The guest cursor and each observer's prior position come from PostgreSQL replay.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("locates fire through an exit and tells each arriving or waiting player only new cues", async ({
  onTestFinished,
}) => {
  const wood = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("arrivals", true, undefined, {
    time: "play",
    policy: { game: { fire: true }, actLengths: { move: 0, pickup: 0 } },
    elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
    facts: [
      { subject: wood, fact: "heat", value: "burning", status: "sealed" },
      { subject: wood, fact: "material", value: "oak" },
    ],
  });
  const here = "Flames cast a flickering light. You smell smoke. You hear fire crackling.";
  const through = (exit: string) =>
    `Firelight flickers through the ${exit} exit. Smoke drifts in through the ${exit} exit. You hear fire crackling through the ${exit} exit.`;
  const fire = ({ perceived }: { perceived: string[] }) =>
    perceived.filter((line) => /flicker|smoke|crackling/i.test(line));
  const a = (await call("shared_join")).value;
  const look = async (token: string) => (await call("play_look", { token })).value;
  expect([...fire(a), ...fire(await look(a.token))]).toEqual([here]);
  const b = (await call("shared_join")).value;
  expect([...fire(b), ...fire(await look(b.token))]).toEqual([here]);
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
  await act(a.token, { kind: "carry", act: "pickup", thingId: wood });
  await act(a.token, north);
  expect(fire(await look(b.token))).toEqual([through("north")]);
  expect(fire(await look(b.token))).toEqual([]);
});
