// test-tier: 1
// test-seconds: 42
// test-claim: The referee sees only the player's last act and words, picks any allowed bed or asks which without changing the world.
// test-reason: Script only the provider's answers behind the play tool, Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { act, blanks, digits } from "./guest-word-case.js";
import { HAWTHORN, STILE, wickerfold } from "./wickerfold-world.js";

const stile = act("plot-claim", { plotId: STILE });
const hawthorn = act("plot-claim", { plotId: HAWTHORN });
const claim = "Claim an open bed.";
const other = "My secret choice is Hawthorn.";
const soak = "Give it a good soak.";

it("chooses one open bed and uses only the current player's last act and words", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("garden", true, wickerfold, {
    refereeScript: {
      [claim]: stile,
      [other]: hawthorn,
      [soak]: {
        ...act("plot-water", { plotId: STILE }, blanks(digits(0, 4, 2))),
        previous: { act: stile.act, words: claim },
        absent: other,
      },
    },
  });
  const guest = (await call("play_join")).value.token;
  const friend = (await call("play_join")).value.token;
  const play = async (token: string, words: string) =>
    (await call("play_act", { token, words })).value.outcome;
  expect(await play(guest, claim)).toMatchObject({
    status: "committed",
    ruling: { act: stile.act },
  });
  expect(await play(friend, other)).toMatchObject({
    status: "committed",
    ruling: { act: hawthorn.act },
  });
  expect(await play(guest, soak)).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "plot-water", plotId: STILE, quantity: 4 } },
  });
});

it("asks which bed with only the matching menu names, then accepts a name", async ({
  onTestFinished,
}) => {
  const words = "Claim the bed.";
  const first = "claim The Stile bed, an open quickcress plot on the green";
  const second = "claim The Hawthorn bed, an open quickcress plot on the green";
  const garden = await (await guestWorlds(onTestFinished))("which", true, wickerfold, {
    refereeScript: {
      [words]: [{ kind: "which" }, stile, hawthorn, { kind: "none" }],
      [second]: hawthorn,
    },
  });
  const { call } = garden;
  const { token } = (await call("play_join")).value;
  const { head } = journalOf(garden);
  const before = await head();
  expect((await call("play_act", { token, words })).value.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: `Which do you mean: ${first}; or ${second}?`,
  });
  expect(await head()).toEqual(before);
  expect((await call("play_act", { token, words: second })).value.outcome).toMatchObject({
    status: "committed",
    ruling: { act: hawthorn.act },
  });
});
