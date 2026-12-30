// test-tier: 1
// test-seconds: 8
// test-claim: A player's notebook has what their own acts told them in and out of the dark: what they heard
//  by listening, found by touch and brought about, and a sound that stopped; it calls a dark place only
//  Darkness and has nothing said in a room they had left; a body that only hears is not told its place’s name or appearance.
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
        if (item.id === "beacon.hammer") return { ...item, light: { flame: true, heat: true } };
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
    "You find: Axe, Larder, Cistern, Hammer, Desk, Chair, Chest, Glass.",
    "Light reaches you now.",
    "The scratching stops.",
    "The tool left a mark on the target.",
    "You come into Chart gallery. A brass rail holds old charts flat against the sea breeze. You see: Pilot.",
  ]);

  // The arrival alone identifies neither a room nor its silent inhabitants.
  const hears = await unsighted;
  const { token: listener } = (await hears.call("shared_join")).value;
  const { token: speaker } = (await hears.call("shared_join")).value;
  await hears.call("shared_say", { token: speaker, text: "Still here." });
  const [came, told] = (await hears.call("shared_notebook", { token: listener })).value.entries;
  expect(came.text).toBe("You come into Somewhere. You cannot see.");
  const place = { kind: "place", id: "beacon.hall", name: "Somewhere" };
  expect(came.about).toEqual([place]);
  expect(told).toMatchObject({ said: "Still here.", about: [{ kind: "person" }, place] });
});

it("lets a watcher see an emote by a player's held lamp", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("watched", true, undefined, {
    policy: ({ spaces, entities }) => ({
      spaces: spaces.map((room) => (room.id === "beacon.hall" ? { ...room, dark: true } : room)),
      entities: entities.map((item) =>
        item.id === "beacon.hammer" ? { ...item, light: { flame: true, heat: true } } : item,
      ),
    }),
    refereeScript: {
      Kindle: { kind: "act", act: { kind: "light", target: "beacon.hammer" } },
    } as never,
  });
  const guest = (await call("start_world", { key: "lamp" })).value.token;
  const { token } = (await call("start_world", { token: guest, key: "lamp" })).value;
  const { invitation } = (await call("invite_to_world", { token, kind: "watch" })).value;
  const watcher = (await call("enter_world", { invitation })).value;
  expect(watcher.as).toBe("watch");
  await call("shared_carry", { token, act: "pickup", thingId: "beacon.hammer" });
  await call("shared_attempt", { token, text: "Kindle" });
  await call("shared_emote", { token, text: "waves" });
  const seen = (await call("shared_look", { token: watcher.token })).value;
  expect(seen.speech).toContainEqual(expect.objectContaining({ text: "waves" }));
});
