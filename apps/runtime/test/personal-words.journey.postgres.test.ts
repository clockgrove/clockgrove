// test-tier: 1
// test-seconds: 15
// test-claim: Words bind only the speaker's own pieces, carried things and known property across rooms.
// test-reason: Two guests must see different hands and replay the real commands chosen by the interpreter.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

it("plays, shows and passes private pieces and names carried and distant property", async ({
  onTestFinished,
}) => {
  const show = "Let my friend see my silver   moon.";
  const pass = "Hand them the token-one please.";
  const play = "Play the morning star.";
  const ambiguous = "Play either Silver Moon or Morning Star.";
  const longerId = "Play token-one-extra.";
  const prefixedId = "Play extra-token-one.";
  const giveLeave = "Let my friend use my desk downstairs.";
  const drop = "Put down the hammer I'm carrying.";
  const objectId = "beacon.desk";
  const hammer = "beacon.hammer";
  const world = await (await guestWorlds(onTestFinished))("personal-words", true, undefined, {
    policy: {
      holdings: [
        {
          id: "tokens",
          stream: "weather",
          deal: 2,
          outside: "nothing",
          pieces: [
            { id: "token-one", name: "Silver Moon" },
            { id: "token-two", name: "Morning Star", article: "a" },
          ],
        },
      ],
    },
    refereeScript: {
      [show]: act("show", { personId: "*" }),
      [pass]: act("pass", { personId: "*" }),
      [play]: act("play"),
      [ambiguous]: act("play"),
      [longerId]: act("play"),
      [prefixedId]: act("play"),
      [giveLeave]: act("own-allow", { objectId, to: "*" }),
      [drop]: act("drop", { objectId: hammer }),
    },
  });
  const { call } = world;
  const { token } = (await call("shared_join")).value;
  const other = (await call("shared_join")).value;
  const say = async (text: string, speaker = token) =>
    (await call("shared_attempt", { token: speaker, text })).value.outcome;
  const hand = async (who: string) =>
    (await call("shared_look", { token: who })).value.holding.pieces
      .map(({ id }: { id: string }) => id)
      .sort();
  const committed = { status: "committed" };
  expect(await hand(token)).toEqual(["token-one", "token-two"]);
  expect(await say(play, other.token)).toMatchObject({ status: "refused" });
  expect(await say(ambiguous)).toMatchObject({ status: "refused" });
  expect(await say(longerId)).toMatchObject({ status: "refused" });
  expect(await say(prefixedId)).toMatchObject({ status: "refused" });
  expect(await hand(token)).toEqual(["token-one", "token-two"]);
  expect(await say(show)).toMatchObject({
    ...committed,
    ruling: { act: { kind: "show", personId: other.personaId } },
  });
  expect(await hand(other.token)).toEqual([]);
  expect(await say(pass)).toMatchObject({
    ...committed,
    ruling: { act: { kind: "pass", personId: other.personaId } },
  });
  expect(await hand(other.token)).toEqual(["token-one"]);
  expect(await hand(token)).toEqual(["token-two"]);
  expect(await say(play)).toMatchObject(committed);
  expect(await hand(token)).toEqual([]);
  const { events, replays } = journalOf(world);
  const publicActs = (await events())
    .filter(({ type }) => type === "visitor.commons")
    .map(({ payload }) => payload.fact);
  expect(publicActs).toEqual([
    { action: "show", to: other.personaId, spaceId: expect.any(String) },
    { action: "pass", to: other.personaId, spaceId: expect.any(String) },
    { action: "play", says: "A visitor played a Morning Star.", spaceId: expect.any(String) },
  ]);
  expect(
    (await call("shared_commons", { token, kind: "own-claim", objectId })).value.outcome,
  ).toMatchObject(committed);
  expect(
    (await call("shared_carry", { token, act: "pickup", thingId: hammer })).value.outcome,
  ).toMatchObject(committed);
  for (const who of [token, other.token])
    expect((await call("shared_go", { token: who, exit: "north" })).value.outcome).toMatchObject(
      committed,
    );
  expect(await say(drop)).toMatchObject({
    ...committed,
    ruling: { act: { kind: "drop", objectId: hammer } },
  });
  expect(await say(giveLeave, other.token)).toMatchObject({ status: "refused" });
  expect(await say(giveLeave)).toMatchObject({
    ...committed,
    ruling: { act: { kind: "own-allow", objectId, to: other.personaId } },
  });
  await replays();
});
