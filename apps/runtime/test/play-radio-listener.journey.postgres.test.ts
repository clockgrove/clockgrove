// test-tier: 1
// test-seconds: 40
// test-claim: Another player's door and lid sound once for a listener, with the author's overrides.
// test-reason: The event-time audience, unread cursor and rendered mix must agree across players.
import { expect, it } from "vitest";
import {
  decodeWorldLook,
  decodeWorldPerceptions,
  worldTurnRecord,
} from "../../../packages/client/src/index.js";
import { RADIO } from "../../media-desk/test/radio-desk.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("sounds another player's door and lid with the next hearing", async ({ onTestFinished }) => {
  const chest = "beacon.chest";
  const { factory, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      acts: { unfasten: { [chest]: "wind" }, fasten: { [chest]: null } },
    },
  });
  const { call, world } = await (await guestWorlds(onTestFinished))("listeners", true, undefined, {
    ...factory,
    time: "play",
    policy: () => ({
      livingOnly: true,
      actLengths: { fasten: 0, unfasten: 0, force: 0, move: 0 },
      allowedMedia: ["picture", "voice", "ambient_sound"],
      guestMedia: ["picture", "voice", "ambient_sound"],
      fastenings: [
        {
          id: "catch",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "north" },
          withstands: 10,
        },
        { id: "lid", kind: "latch", on: { entityId: chest }, withstands: 10 },
      ],
    }),
  });
  async function listen(token: string, expected: string[]) {
    const start = mixes.length;
    const { value } = await call("play_look", { token, turnMedia: "radio", presents: "sound" });
    if (value.clip)
      await expect
        .poll(
          async () =>
            (await call("play_look", { token, clip: value.clip, presents: "sound" })).value.clip,
        )
        .toBeUndefined();
    const parts = mixes.slice(start);
    expect(parts).toContainEqual(expect.objectContaining({ role: "speech" }));
    expect(parts.filter((p) => p.role === "effect").map((p) => p.name)).toEqual(expected);
    return value;
  }
  for (const privateWorld of [true, false]) {
    const actor = (await call(privateWorld ? "play_start" : "play_join")).value;
    const join = async () =>
      (await call("play_join", privateWorld ? { invitation: actor.invitation } : {})).value.token;
    const witness = await join();
    const away = await join();
    const play = async (action: object, token = actor.token) => {
      const { value } = await call("play_act", { token, action });
      expect(value.outcome).toMatchObject({ status: "committed" });
    };
    await play({ kind: "unfasten", target: "north" });
    await play({ kind: "go", exit: "north" }, away);
    await play({ kind: "unfasten", target: chest });
    await play({ kind: "fasten", target: chest });
    const heard = await listen(witness, ["A door.", "wind."]);
    const scope = await guestScope(world.origin, witness);
    const look = decodeWorldLook(
      await (
        await poster(world.origin)("/v1/runtime/visitors/look", { version: 1, ...scope }, witness)
      ).json(),
    );
    const turn = worldTurnRecord({ look, perceived: decodeWorldPerceptions(heard) });
    expect(turn.lines.flatMap((line) => line.doorSound ?? [])).toEqual([
      { kind: "unfasten", target: "north" },
      { kind: "unfasten", target: chest },
      { kind: "fasten", target: chest },
    ]);
    await listen(witness, []);
    await listen(away, []);
    await play({ kind: "fasten", target: "north" });
    await play({ kind: "force", target: "north" });
    const distant = await listen(away, ["A door."]);
    expect(JSON.stringify(distant.items)).not.toContain("beacon.chest");
  }
}, 60_000);

it("matches silent and custom latch sounds without sight", async ({ onTestFinished }) => {
  const { factory, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      acts: { unfasten: { north: "wind" }, fasten: { north: null }, force: { north: null } },
    },
  });
  const { call } = await (await guestWorlds(onTestFinished))("dark-listeners", true, undefined, {
    ...factory,
    time: "play",
    policy: ({ spaces }) => ({
      livingOnly: true,
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? { ...room, dark: true, exits: room.exits.map((exit) => ({ ...exit, lit: true })) }
          : room,
      ),
      actLengths: { fasten: 0, unfasten: 0, force: 0 },
      allowedMedia: ["picture", "voice", "ambient_sound"],
      guestMedia: ["picture", "voice", "ambient_sound"],
      fastenings: [
        {
          id: "catch",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "north" },
          withstands: 10,
        },
      ],
    }),
  });
  const actor = (await call("play_join")).value.token;
  const { token } = (await call("play_join")).value;
  for (const kind of ["unfasten", "fasten", "force"]) {
    const { value } = await call("play_act", { token: actor, action: { kind, target: "north" } });
    expect(value.outcome).toMatchObject({ status: "committed", performed: { kind } });
  }
  const { value } = await call("play_look", { token, turnMedia: "radio", presents: "sound" });
  if (value.clip)
    await expect
      .poll(
        async () =>
          (await call("play_look", { token, clip: value.clip, presents: "sound" })).value.clip,
      )
      .toBeUndefined();
  expect(JSON.stringify(value.items)).toContain("You hear a latch move.");
  expect(JSON.stringify(value.items)).not.toContain("north");
  expect(mixes.filter((p) => p.role === "effect").map((p) => p.name)).toEqual(["wind."]);
}, 60_000);
