// test-tier: 1
// test-seconds: 25
// test-claim: Unmatched words and guidance in darkness suggest usable senses and carried light without revealing hidden contents.
// test-reason: Guest play builds the words menu from the player's body and persisted inventory and room light.
import { expect, it, type TestContext } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { facts, hammer } from "./living-play.js";

const unmatched = "Grab the thing that's humming.";
const refusal = "Nothing you can do here matches that.";
const guidance = "It is too dark to see.";

async function storeRoom(ctx: TestContext, senses?: string[]) {
  const start = await guestWorlds(ctx.onTestFinished);
  const { call } = await start("dark", true, undefined, {
    time: "play",
    steadyWeather: true,
    refereeScript: { [unmatched]: { kind: "none" } },
    ...(senses && { facts: facts("visitor", { senses }) }),
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      spaces: spaces.map(({ denyEntry, ...room }) =>
        room.id === "beacon.store"
          ? { ...room, dark: true }
          : { ...room, ...(denyEntry && { denyEntry }) },
      ),
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: false, heat: false } } : item,
      ),
    }),
  });
  const { token } = (await call("play_join", { name: "Ada" })).value;
  const act = async (action: object) => {
    expect((await call("play_act", { token, action })).value.outcome.status).toBe("committed");
  };
  const reason = async (words: string) =>
    (await call("play_act", { token, words })).value.outcome.reason;
  const help = async () => [await reason(unmatched), await reason("what do I do now")];
  return { act, help, reason };
}

it("offers the same dark help with and without a hidden light and adds lighting only while carrying it", async (ctx) => {
  const { act, help } = await storeRoom(ctx);
  await act({ kind: "go", exit: "east" });
  const unladen = [refusal, guidance].map((line) => line + " You could listen; or feel around.");
  expect(await help()).toEqual(unladen);
  await act({ kind: "go", exit: "west" });
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "go", exit: "east" });
  expect(await help()).toEqual(
    [refusal, guidance].map(
      (line) => line + " You could listen; feel around; or light a light you carry.",
    ),
  );
  await act({ kind: "carry", act: "drop", thingId: hammer });
  expect(await help()).toEqual(unladen);
  await act({ kind: "touch" });
  expect(await help()).toEqual(unladen);
});

it("keeps the visible suggestions and omits hearing when the body lacks it in darkness", async (ctx) => {
  const { act, help, reason } = await storeRoom(ctx, ["sight", "touch"]);
  expect(await reason(unmatched)).toBe(
    refusal +
      " You could look at Axe; take the way called north, a way out; talk to Keeper; or use a tool.",
  );
  await act({ kind: "go", exit: "east" });
  expect(await help()).toEqual([refusal, guidance].map((line) => line + " You could feel around."));
});
