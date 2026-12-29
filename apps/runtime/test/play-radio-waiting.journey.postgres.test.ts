// test-tier: 1
// test-seconds: 40
// test-claim: A queued drop in darkness sounds on the gallery floor once, on the next look.
// test-reason: The running clock, guest cursor and radio mix share a committed PostgreSQL receipt.
import { expect, it } from "vitest";
import { decodeWorldLook, worldTurnRecord } from "../../../packages/client/src/index.js";
import { RADIO } from "../../media-desk/test/radio-desk.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { recordedFactory } from "./recorded-factory.js";
import { controlClock } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

it("sounds the waited drop on the dark gallery floor only on the next look", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const gallery = "beacon.gallery";
  const minute = 60_000;
  const { factory, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      places: { [gallery]: { floor: "stone" } },
      things: { [hammer]: "iron" },
    },
  });
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("waiting", true, undefined, {
    ...factory,
    time: "either",
    policy: ({ spaces }) => ({
      livingOnly: true,
      allowedMedia: ["picture", "voice", "ambient_sound"],
      guestMedia: ["picture", "voice", "ambient_sound"],
      actLengths: { pickup: 0, move: minute, drop: minute },
      spaces: spaces.map((space) => (space.id === gallery ? { ...space, dark: true } : space)),
    }),
  });
  const { token } = (await call("play_join")).value;
  const scope = await guestScope(world.origin, token);
  expect((await controlClock(world, scope, "ResumeWorld")).ok).toBe(true);
  const act = async (action: object) => (await call("play_act", { token, action })).value;
  expect((await act({ kind: "carry", act: "pickup", thingId: hammer })).outcome).toMatchObject({
    status: "committed",
  });
  const walk = await act({ kind: "go", exit: "north" });
  expect(walk.look.place).toMatchObject({ id: gallery, name: "Darkness" });
  const drop = await act({ kind: "carry", act: "drop", thingId: hammer });
  expect(drop.outcome).toMatchObject({ status: "waiting" });
  async function advance() {
    const pass = await poster(world.origin)(
      new URL(world.clock.advance).pathname,
      { ...scope, spanMs: minute },
      world.owner.credential,
    );
    expect(await pass.json()).toMatchObject({ complete: true });
  }
  await advance();
  const sql = truthOf(fixture as never);
  await expect
    .poll(() => sql("SELECT count(*) FROM clockgrove.waiting_acts WHERE settled_at IS NOT NULL"))
    .toBe("1");
  async function listen() {
    const from = mixes.length;
    const { value } = await call("play_look", { token, turnMedia: "radio", presents: "sound" });
    expect(value.look.acts).toMatchObject([{ status: "committed" }]);
    if (value.clip)
      await expect
        .poll(
          async () =>
            (await call("play_look", { token, clip: value.clip, presents: "sound" })).value.clip,
        )
        .toBeUndefined();
    return mixes
      .slice(from)
      .filter((part) => part.role === "effect")
      .map((part) => part.name);
  }
  expect(await listen()).toEqual(["Something falls on the stone floor."]);
  expect(await listen()).toEqual([]);

  // The SDK has a separate look checkpoint. A delayed walk also carries its authored way.
  const look = async () =>
    decodeWorldLook(
      await (
        await poster(world.origin)("/v1/runtime/visitors/look", { version: 1, ...scope }, token)
      ).json(),
    );
  const before = { look: await look() };
  expect((await act({ kind: "go", exit: "south" })).outcome).toMatchObject({ status: "waiting" });
  await advance();
  await expect
    .poll(() => sql("SELECT count(*) FROM clockgrove.waiting_acts WHERE settled_at IS NOT NULL"))
    .toBe("2");
  const arrival = { look: await look() };
  expect(worldTurnRecord(arrival, before).completed).toEqual([{ kind: "move", target: "south" }]);
  expect(worldTurnRecord({ look: await look() }, arrival).completed).toBeUndefined();

  // In a private world on play time the same impact belongs to the drop itself.
  const player = (await call("play_start", { time: "play" })).value.token;
  for (const action of [
    { kind: "carry", act: "pickup", thingId: hammer },
    { kind: "go", exit: "north" },
  ]) {
    expect((await call("play_act", { token: player, action })).value.outcome.status).toBe(
      "committed",
    );
  }
  const from = mixes.length;
  const { value } = await call("play_act", {
    token: player,
    action: { kind: "carry", act: "drop", thingId: hammer },
    turnMedia: "radio",
    presents: "sound",
  });
  expect(value.outcome.status).toBe("committed");
  if (value.clip)
    await expect
      .poll(
        async () =>
          (await call("play_look", { token: player, clip: value.clip, presents: "sound" })).value
            .clip,
      )
      .toBeUndefined();
  expect(
    mixes
      .slice(from)
      .filter((part) => part.role === "effect")
      .map((part) => part.name),
  ).toEqual(["Something falls on the stone floor."]);
}, 60_000);
