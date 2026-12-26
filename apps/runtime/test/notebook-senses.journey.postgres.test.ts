// test-tier: 1
// test-seconds: 25
// test-claim: A player's notebook has what their own acts told them in and out of the dark: what they heard
//  by listening, found by touch and brought about, and a sound that stopped; it calls a dark place only
//  Darkness and has nothing said in a room they had left; a body that only hears is not told what a place looks like.
// test-reason: What an act told its player is in its receipt and in private evidence, which only a served
//  world on its own database writes and lets the player's own reads reach.
import { expect, it } from "vitest";
import { guestWorlds, scratch } from "./guest-shared-world.js";

it("keeps what a player finds, hears and brings about, and nothing from another room", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const act = (kind: string, target?: string) => ({
    kind: "act",
    act: { kind, ...(target && { target }) },
  });
  const mice = {
    id: "mice",
    spaceId: "beacon.hall",
    radius: 0,
    silentWhenLit: true,
    description: "Mice scratch in the wall.",
    stopped: "The scratching stops.",
    returned: "The scratching begins again.",
  };
  const world = await guestWorlds(onTestFinished);
  const unsighted = world("hearing", true, undefined, {
    policy: { notebook: true },
    facts: [{ subject: "visitor", fact: "senses", value: ["hearing"] }],
  });
  const { call } = await world("notebook", true, undefined, {
    policy: ({ spaces, entities }) => ({
      notebook: true,
      spaces: spaces.map((room) => (room.id === "beacon.hall" ? { ...room, dark: true } : room)),
      entities: entities.map((item) => {
        if (item.id === "beacon.hammer") return { ...item, light: true };
        return item.id === "beacon.axe-01"
          ? { ...item, discoverBy: "touch", group: "driftwood" }
          : item;
      }),
      standingSounds: [mice],
    }),
    refereeScript: {
      Listen: act("listen"),
      Feel: act("touch"),
      Kindle: act("light", "beacon.hammer"),
    } as never,
  });
  const join = async () => (await call("shared_join")).value.token as string;
  const [token, other] = [await join(), await join()];
  const attempt = (text: string) => call("shared_attempt", { token, text });
  await attempt("Listen");
  await attempt("Feel");
  await call("shared_carry", { token, act: "pickup", thingId: "beacon.hammer" });
  await attempt("Kindle");
  await attempt(scratch);
  await call("shared_go", { token, exit: "north" });
  await call("shared_say", { token: other, text: "Alone at last." });
  const { entries } = (await call("shared_notebook", { token })).value;
  expect(entries.map(({ text }: { text: string }) => text)).toEqual([
    "You come into Darkness. It is too dark to see.",
    "You listen. Mice scratch in the wall.",
    "You find: Axe.",
    "The scratching stops.",
    "The tool left a mark on the target.",
    "You come into Chart gallery. A brass rail holds old charts flat against the sea breeze. You see: Pilot.",
  ]);

  // A body that only hears is told of a place as its look tells it, by what stands there.
  const hears = await unsighted;
  const { token: listener } = (await hears.call("shared_join")).value;
  const [came] = (await hears.call("shared_notebook", { token: listener })).value.entries;
  expect(came.text).toMatch(
    /^You come into Lighthouse hall\. You cannot see\. Here with you: Keeper,/u,
  );
});
