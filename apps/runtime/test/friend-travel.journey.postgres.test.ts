// test-tier: 1
// test-seconds: 8.7
// test-claim: Identifies both bearers and hears the load as the light moves
// test-reason: The served guest tools resolve each witness against PostgreSQL history.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Identifies both bearers and hears the load as the light moves", { timeout: 60000 }, async ({
  onTestFinished,
}) => {
  const chest = "beacon.chest";
  const { call } = await (await guestWorlds(onTestFinished))("travel", true, undefined, {
    time: "play",

    policy: ({ spaces, entities, mobility }) => ({
      carrying: true,
      spaces: spaces.map((room) => ({
        ...room,
        dark: true,
        exits: room.exits.map((exit) => ({ ...exit, lit: true })),
      })),
      entities: entities.map((item) =>
        item.id === chest ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((k) =>
          k.id === "beacon.chest-kind" ? { ...k, mobility: "world" } : k,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
      { subject: "beacon.gallery", fact: "sky", value: "covered" },
      { subject: "beacon.hall", fact: "sky", value: "covered" },
    ],
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join();
  const name = (p: typeof a) => "Guest " + p.personaId.slice(14, 20);
  const who = name(a);
  const act = async (action: object, p = a) => {
    const out = (await call("play_act", { token: p.token, action })).value.outcome;
    expect(out, JSON.stringify([action, out?.reason])).toMatchObject({ status: "committed" });
  };
  const seen = async () => (await call("shared_look", { token: b.token })).value.perceived;
  const c = await join(),
    d = await join();
  await act({ kind: "light", target: chest });
  await act({ kind: "go", exit: "north" }, d);
  await act({ kind: "lift", objectId: chest, personId: c.personaId });
  await act({ kind: "accept", personId: a.personaId, help: "lift", objectId: chest }, c);
  await seen();
  await act({ kind: "go", exit: "north" });
  const both = who + " and " + name(c);
  expect(await seen()).toEqual([
    "You hear heavy footsteps.",
    `${both} carry Chest out together, by the way north. It is dark here now.`,
  ]);
  expect((await call("shared_look", { token: d.token })).value.perceived).toEqual([
    "You hear heavy footsteps.",
    `${both} carry Chest in together. Light reaches you now.`,
  ]);
});
