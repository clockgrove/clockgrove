// test-tier: 1
// test-seconds: 40
// test-claim: An unseen latch and crash respect silent and custom effects without naming the exit.
// test-reason: Only the event-time hearing and recorded factory mix together prove the override.
import { expect, it } from "vitest";
import { decodeWorldPerceptions } from "../../../packages/client/src/index.js";
import { RADIO } from "../../media-factory/test/radio-fixtures.js";
import { guestWorlds } from "./guest-shared-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("matches silent and custom latch sounds without sight", async ({ onTestFinished }) => {
  const { factory, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      acts: { unfasten: { north: "wind" }, fasten: { north: null }, force: { north: null } },
    },
  });
  const { call } = await (await guestWorlds(onTestFinished))("dark-listeners", true, undefined, {
    ...factory,
    holdMediaTime: true,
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
  const cues = decodeWorldPerceptions(value).flatMap((item) => item.doorSound ?? []);
  expect(cues).toEqual([
    { kind: "door", effect: "wind" },
    { kind: "door", effect: null },
    { kind: "door", effect: null },
  ]);
  expect(mixes.filter((p) => p.role === "effect").map((p) => p.name)).toEqual(["wind."]);
}, 60_000);
