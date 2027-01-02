// test-tier: 1
// test-seconds: 40
// test-claim: A queued drop in darkness sounds on the gallery floor once, on the next look. A replayed sleep adds no spoken line.
// test-reason: The running clock, guest cursor and radio mix share a committed PostgreSQL receipt.
import { expect, it } from "vitest";
import { decodeWorldLook, worldTurnRecord } from "../../../packages/client/src/index.js";
import { RADIO } from "../../media-factory/test/radio-fixtures.js";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { recordedFactory } from "./recorded-factory.js";
import { controlClock } from "./wickerfold-world.js";

it("sounds the waited drop on the dark gallery floor only on the next look", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const gallery = "beacon.gallery";
  const minute = 60_000;
  const { factory, inputs, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      places: { [gallery]: { floor: "stone" } },
      things: { [hammer]: "iron" },
    },
  });
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("waiting", true, undefined, {
    ...factory,
    holdMediaTime: true,
    time: "either",
    // Keep weather and resident decisions out of the two one-minute advances.
    steadyWeather: true,
    decisionAndTideIntervalMs: 60n * BigInt(minute),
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
  const dropHammer = async () =>
    (
      await call("play_act", {
        token,
        action: { kind: "carry", act: "drop", thingId: hammer },
        key: "drop",
      })
    ).value;
  const drop = await dropHammer();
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
  // Wait for the owner without consuming a look.
  const settled = () =>
    adminSql(
      fixture!.environment,
      "SELECT count(*) FROM clockgrove.waiting_acts WHERE settled_at IS NOT NULL",
    );
  await expect.poll(settled).toBe("1");
  async function listen(player: string, action?: object, status = "committed") {
    const from = mixes.length;
    const { value } = await call(action ? "play_act" : "play_look", {
      token: player,
      ...(action && { action }),
      turnMedia: "radio",
      presents: "sound",
    });
    if (action) expect(value.outcome.status).toBe(status);
    else
      expect(value.look.acts).toMatchObject([
        { id: drop.outcome.id, status: "committed" },
        { status: "waiting" },
      ]);
    if (value.clip)
      await expect
        .poll(
          async () =>
            (await call("play_look", { token: player, clip: value.clip, presents: "sound" })).value
              .clip,
        )
        .toBeUndefined();
    return mixes
      .slice(from)
      .filter((part) => part.role === "effect")
      .map((part) => part.name);
  }
  // Queuing the walk leaves the feed unread until the next look.
  expect(await listen(token, { kind: "go", exit: "south" }, "waiting")).toEqual([]);
  expect(await listen(token)).toEqual(["Something falls on the stone floor."]);
  expect(await listen(token)).toEqual([]);

  // The SDK has a separate look checkpoint. A delayed walk also carries its authored way.
  const look = async () =>
    decodeWorldLook(
      await (
        await poster(world.origin)("/v1/runtime/visitors/state", { version: 1, ...scope }, token)
      ).json(),
    );
  const before = { look: await look() };
  await advance();
  await expect.poll(settled).toBe("2");
  const arrival = { look: await look() };
  expect(worldTurnRecord(arrival, before).completed).toEqual([{ kind: "move", target: "south" }]);
  expect(worldTurnRecord({ look: await look() }, arrival).completed).toBeUndefined();

  const recap = async () => (await call("play_recap", { token })).value.acts;
  expect((await recap()).slice(-2)).toMatchObject([
    { kind: "drop", outcome: { status: "committed" } },
    { kind: "move", outcome: { status: "committed" } },
  ]);
  // Recovering a waiting command after settlement must leave its original receipt in place.
  const beforeRecovery = await recap();
  expect((await dropHammer()).outcome.status).toBe("committed");
  expect(await recap()).toEqual(beforeRecovery);
  const attempt = async () =>
    (await call("play_act", { token, action: { kind: "go", exit: "missing" }, key: "missing" }))
      .value;
  const missing = await attempt();
  expect(missing.outcome.status).toBe("waiting");
  await advance();
  await expect.poll(settled).toBe("3");
  const settledActs = await recap();
  const refusal = settledActs.at(-1);
  expect(refusal).toEqual({
    kind: "move",
    operands: { exit: "missing" },
    outcome: {
      status: "refused",
      code: "no-exit",
      reason: "There is no such exit here.",
      refusalId: missing.outcome.id,
    },
  });
  expect((await call("play_why", { token, refusalId: missing.outcome.id })).value.refusal).toEqual(
    refusal,
  );

  expect((await attempt()).refusalId).toBe(missing.outcome.id);
  expect(await recap()).toEqual(settledActs);

  // In a private world on play time the same impact belongs to the drop itself.
  const player = (await call("play_start", { time: "play" })).value.token;
  const nap = { token: player, key: "nap", action: { kind: "sleep", minutes: 1 } };
  const slept = (await call("play_act", nap)).value;
  expect(slept.outcome).toMatchObject({ status: "committed", text: "You waited." });
  const clipIndex = inputs.length;
  const replay = (await call("play_act", { ...nap, turnMedia: "radio", presents: "sound" })).value;
  expect(replay.outcome).toEqual(slept.outcome);
  expect(inputs[clipIndex]!.world.lines).toEqual([]);
  for (const action of [
    { kind: "carry", act: "pickup", thingId: hammer },
    { kind: "go", exit: "north" },
  ]) {
    expect((await call("play_act", { token: player, action })).value.outcome.status).toBe(
      "committed",
    );
  }
  expect(await listen(player, { kind: "carry", act: "drop", thingId: hammer })).toEqual([
    "Something falls on the stone floor.",
  ]);
}, 60_000);
