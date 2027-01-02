// test-tier: 1
// test-seconds: 35
// test-claim: Unmatched words and guidance in darkness suggest usable senses and carried light without revealing hidden contents.
// test-reason: Guest play builds the words menu from the player's body and persisted inventory and room light.
import { expect, it, type TestContext } from "vitest";
import { chartsGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { guestWorlds } from "./guest-shared-world.js";
import { facts, hammer } from "./living-play.js";

const unmatched = "Grab the thing that's humming.";
const refusal = "Nothing you can do here matches that.";
const guidance = "It is too dark to see.";

async function storeRoom(
  ctx: TestContext,
  { senses, fuel }: { senses?: string[]; fuel?: number } = {},
) {
  const start = await guestWorlds(ctx.onTestFinished);
  const { call } = await start("dark", true, undefined, {
    time: "play",
    steadyWeather: true,
    ...(fuel && {
      stacks: { hammer: ["oil", fuel] as const },
      behavior: {
        processes: [
          {
            id: "wick",
            firstAtMs: 60000n,
            periodMs: 60000n,
            principalId: "steward",
            command: {
              type: "amount.settle",
              payload: {
                schemaVersion: 1,
                kind: "oil",
                objectId: hammer,
                quantity: 1,
                change: "use",
                when: { burning: true },
              },
            },
          },
        ],
      },
    }),
    refereeScript: { [unmatched]: { kind: "none" } },
    ...(senses && { facts: facts("visitor", { senses }) }),
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      games: [chartsGame],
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
  const unladen = [refusal, guidance].map(
    (line) =>
      line + " You could listen; feel around; or take the way called west, to Lighthouse hall.",
  );
  expect(await help()).toEqual(unladen);
  await act({ kind: "go", exit: "west" });
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "go", exit: "east" });
  expect(await help()).toEqual(
    [refusal, guidance].map(
      (line) =>
        line +
        " You could listen; feel around; light a light you carry; or take the way called west, to Lighthouse hall.",
    ),
  );
  await act({ kind: "carry", act: "drop", thingId: hammer });
  expect(await help()).toEqual(unladen);
  await act({ kind: "touch" });
  expect(await help()).toEqual(
    [refusal, guidance].map(
      (line) =>
        line +
        " You could listen; feel around; take the way called west, to Lighthouse hall; or pick up Hammer.",
    ),
  );
});

it("keeps the visible suggestions and omits hearing when the body lacks it in darkness", async (ctx) => {
  const { act, help, reason } = await storeRoom(ctx, { senses: ["sight", "touch"] });
  expect(await reason(unmatched)).toBe(
    refusal +
      " You could look at Axe; take the way called north, a way out; talk to Keeper; or use a tool.",
  );
  await act({ kind: "go", exit: "east" });
  await act({ kind: "game-start", game: "charts" });
  expect(await help()).toEqual(
    [refusal, "Charts: Visit the gallery."].map(
      (line) => line + " You could feel around; or take the way called west, to Lighthouse hall.",
    ),
  );
});

it("stops suggesting a carried light when it runs out of fuel", async (ctx) => {
  const { act, help } = await storeRoom(ctx, { fuel: 1 });
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "go", exit: "east" });
  expect(await help()).toEqual(
    [refusal, guidance].map(
      (line) =>
        line +
        " You could listen; feel around; light a light you carry; or take the way called west, to Lighthouse hall.",
    ),
  );
  await act({ kind: "light", target: hammer });
  await act({ kind: "sleep", minutes: 1 });
  expect(await help()).toEqual(
    [refusal, guidance].map(
      (line) =>
        line + " You could listen; feel around; or take the way called west, to Lighthouse hall.",
    ),
  );
});
