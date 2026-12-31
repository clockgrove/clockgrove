// test-tier: 1
// test-seconds: 55
// test-claim: Garden co-owners can put an invited visitor outside with their belongings, lift the exclusion or end the claim, without blocking a neighbour's only path.
// test-reason: Checks play tools, movement and replay against the same PostgreSQL journal.
import { expect, it } from "vitest";
import { guestScope, guestWorlds, journalOf, poster, visitor } from "./guest-shared-world.js";

it("keeps a guest out of a shared potting shed without cutting off its path", async ({
  onTestFinished,
}) => {
  const plot = "beacon.tower",
    shed = "beacon.store";
  const world = await (await guestWorlds(onTestFinished))("garden", true, undefined, {
    time: "play",
    modelsOff: true,
    steadyWeather: true,
    policy: ({ spaces }) => ({
      steppedOutBody: "out",
      actLengths: { build: 0, claim: 0, share: 0, access: 0, move: 0, pickup: 0, drop: 0 },
      spaces: spaces.map((s) => ({
        ...s,
        ...(s.id === plot && { name: "Colony vegetable plot" }),
        exits: s.id === shed ? [] : s.exits.filter((e) => e.to !== shed),
      })),
      commons: {
        claimable: [plot],
        lots: [shed],
        builderRoles: ["world-guest"],
        residentRoles: ["world-guest"],
        quorum: 2,
        settings: [],
        materials: [],
        recipes: [],
      },
    }),
  });
  const { call } = world;
  const join = async () => (await call("play_join")).value;
  const a = await join(),
    b = await join(),
    guest = await join();
  const act = async (who: typeof a, action: object) =>
    (await call("play_act", { token: who.token, action })).value.outcome;
  const done = async (who: typeof a, action: object) =>
    expect(await act(who, action), JSON.stringify(action)).toMatchObject({ status: "committed" });
  const north = { kind: "go", exit: "north" },
    inside = { kind: "go", exit: "shed" };
  const hammer = { kind: "carry", thingId: "beacon.hammer" };
  const exclude = { kind: "exclude", spaceId: shed, personaId: visitor(guest.personaId).name };
  await done(a, north);
  await done(a, { kind: "go", exit: "up" });
  await done(a, { kind: "claim" });
  await done(guest, { ...hammer, act: "pickup" });
  await done(guest, north);
  await done(a, { ...exclude, spaceId: plot });
  expect(await act(guest, { kind: "go", exit: "up" })).toMatchObject({
    status: "refused",
    code: "entry-denied",
    reason: "You have been excluded from this place.",
  });
  await done(a, { ...exclude, kind: "unexclude", spaceId: plot });
  await done(a, {
    kind: "build",
    exit: "shed",
    returnExit: "out",
    name: "Potting shed",
    description: "Seed trays cover every shelf.",
  });
  // A private dead end becomes a through route when the shed gains another holder.
  await done(a, { ...exclude, spaceId: plot });
  await done(a, { kind: "share", spaceId: shed, personaId: b.personaId });
  await done(a, { kind: "access", spaceId: shed, entry: "invited", admit: [guest.personaId] });
  await done(guest, { kind: "go", exit: "up" });
  const enter = () => call("play_act", { token: guest.token, key: "enter-shed", action: inside });
  expect((await enter()).value.look.place.description).toBe("Seed trays cover every shelf.");
  expect(await act(a, { ...exclude, personaId: b.personaId })).toMatchObject({
    status: "refused",
    code: "already-shared",
  });
  expect(await act(a, { ...exclude, spaceId: plot })).toMatchObject({
    status: "refused",
    code: "cuts-passage",
    reason: "That would cut off the only way to another place or the way back.",
  });
  await done(a, exclude);
  expect((await call("scene", { token: guest.token })).value).toMatchObject({
    place: { id: plot },
    inventory: ["beacon.hammer"],
  });
  expect(await act(guest, inside)).toMatchObject({
    status: "refused",
    code: "entry-denied",
    reason: "You have been excluded from this place.",
  });
  await done(b, { ...exclude, kind: "unexclude" });
  expect((await call("play_mute", { token: guest.token, personId: a.personaId })).error).toBe(
    false,
  );
  expect((await enter()).value.look.place.description).toBe("Potting shed");
  await done(guest, inside);
  const scope = { version: 1, ...(await guestScope(world.world.origin, guest.token)) };
  const turn = await poster(world.world.origin)(
    "/v1/runtime/visitors/turn",
    { scope, turnMedia: "radio" },
    guest.token,
  );
  expect(await turn.json()).toMatchObject({
    answer: { look: { name: "Potting shed", description: "Potting shed" } },
  });
  expect((await call("scene", { token: guest.token })).value.place).toMatchObject({
    name: "Potting shed",
    description: "Potting shed",
  });
  await done(guest, { ...hammer, act: "drop" });
  expect(
    (await call("play_leave", { token: guest.token, stepOut: true })).value.outcome.status,
  ).toBe("committed");
  await done(b, exclude);
  await done(guest, north);
  await done(guest, { kind: "go", exit: "up" });
  await done(a, { kind: "release", spaceId: shed });
  expect(await act(guest, inside)).toMatchObject({ status: "refused", code: "entry-denied" });
  await done(b, { kind: "release", spaceId: shed });
  await done(guest, inside);
  await journalOf(world).replays();
}, 120_000);
