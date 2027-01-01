// test-tier: 1
// test-seconds: 39
// test-claim: A listener privately filters one player across rooms, visits, live subscriptions, replay and writing while seeing physical acts.
// test-reason: Served play tools, app reads and subscriptions share a PostgreSQL world.
import { expect, it } from "vitest";
import { guestScope, guestWorlds, journalOf, line, poster, visitor } from "./guest-shared-world.js";
import { PHOTO } from "./guest-word-case.js";

it("keeps words out of the masked ball without hiding the dancer", async ({ onTestFinished }) => {
  const { client, call, listen, world } = await (await guestWorlds(onTestFinished))(
    "palace",
    true,
    undefined,
    {
      policy: ({ spaces, entities }) => ({
        notebook: true,
        carrying: true,
        spaces: spaces.map((room) =>
          room.id === "beacon.hall"
            ? { ...room, name: "Palace ballroom" }
            : room.id === "beacon.gallery"
              ? { ...room, name: "Minstrels' gallery" }
              : room,
        ),
        entities: entities.map((item) =>
          item.id === "beacon.hammer"
            ? { ...item, name: "Silver mask", description: "A mask for the ball." }
            : item,
        ),
      }),
    },
  );
  const tools = (await client.listTools()).tools;
  for (const name of ["play_mute", "play_muted", "play_unmute"])
    expect(tools.find((tool) => tool.name === name)?.description).toMatch(/mute|words/i);
  const join = async () => (await call("play_join")).value;
  const dancer = await join(),
    listener = await join(),
    witness = await join();
  const { token } = listener;
  const personId = dancer.personaId;
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await call(name, { token, ...args });
    expect(reply.error, name).toBe(false);
    return reply.value;
  };
  const act = async (kind: string, args: Record<string, unknown>) => {
    const result = await run(kind, { token: dancer.token, ...args });
    expect(result.outcome, kind).toMatchObject({ status: "committed" });
  };
  await act("say", { text: "Scarlet cloak" });
  const keyed = { key: "before" };
  const first = await run("wait", keyed);
  expect(first.speech).toEqual([line(personId, "Scarlet cloak")]);
  const muted = { muted: [{ id: personId, name: visitor(personId).name }] };
  expect(await run("play_mute", { personId })).toMatchObject(muted);
  expect(await run("play_muted", { token: dancer.token })).toMatchObject({ muted: [] });
  expect(await run("wait", keyed)).toMatchObject({ speech: [] });
  const next = await listen("visitor.speech", { token }, "poll");
  await act("say", { text: "Scarlet silk" });
  await act("whisper", { personId: listener.personaId, text: "Scarlet velvet" });
  await act("emote", { text: "waves a scarlet glove" });
  await act("carry", { act: "pickup", thingId: "beacon.hammer" });
  const seen = await run("play_look", { token: witness.token });
  expect(seen.speech).toContainEqual(line(personId, "Scarlet silk"));
  expect(seen.speech).toContainEqual(line(personId, "waves a scarlet glove", "emote"));
  const { eventIds } = seen.items.find(
    (item: { speech?: { text: string } }) => item.speech?.text === "Scarlet silk",
  );
  await run("say", { token: witness.token, text: "Blue silk" });
  await next({ kind: "say", speakerId: witness.personaId, text: "Blue silk" });
  const look = await run("play_look");
  expect(look.look.people).toContainEqual(visitor(personId));
  expect(look.speech).toEqual([line(witness.personaId, "Blue silk")]);
  expect(look.perceived).toContain(visitor(personId).name + " takes Silver mask.");
  expect(await run("play_why", { eventIds })).toMatchObject({ events: [], unknown: true });
  const scope = await guestScope(world.origin, token);
  let away: unknown;
  // The summary reads only what every older transaction has passed, and one elsewhere can hold it back.
  await expect
    .poll(async () => {
      const response = await poster(world.origin)(
        "/v1/runtime/away-summary",
        { version: 1, ...scope },
        token,
      );
      expect(response.status).toBe(200);
      away = await response.json();
      return JSON.stringify(away);
    })
    .toContain("Blue silk");
  for (const value of [look, await run("play_recap"), await run("play_notebook"), away]) {
    expect(JSON.stringify(value)).not.toMatch(/scarlet/i);
    expect(JSON.stringify(value)).toContain("Blue silk");
  }
  for (const player of [dancer, listener]) {
    await run("play_leave", { token: player.token, stepOut: true });
    await run("play_join", { token: player.token });
    expect((await run("go", { token: player.token, exit: "north" })).outcome.placeId).toBe(
      "beacon.gallery",
    );
  }
  expect(await run("play_muted")).toMatchObject(muted);
  await act("say", { text: "Scarlet ribbon" });
  expect((await run("scene")).speech).toEqual([]);
  expect(await run("play_unmute", { personId })).toMatchObject({ muted: [] });
  await act("say", { text: "Dance again?" });
  expect((await run("scene")).speech).toEqual([line(personId, "Dance again?")]);
});

it("shows a cabin photograph with just the writing its reader can hear", async ({
  onTestFinished,
}) => {
  const ship = await (await guestWorlds(onTestFinished))("ship", true, undefined, {
    policy: ({ spaces }) => ({
      spaces: spaces.map((room) => ({
        ...room,
        name: room.id === "beacon.hall" ? "Crew cabin" : "Ship " + room.name,
      })),
      bringing: {
        level: "words",
        photograph: { becomes: "a star chart", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
    }),
  });
  const { call } = ship;
  const { token, personaId } = (await call("play_join")).value;
  const reader = (await call("play_join")).value.token;
  await call("say", { token, text: "Docked." });
  const { read } = journalOf(ship);
  const [pilot] = await read(
    "SELECT tenant_id,world_id,principal_id FROM clockgrove.events WHERE event_type='VisitorSpeech'",
  );
  await read(
    `INSERT INTO clockgrove.media_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
    VALUES ($1,$2,$3,$4,'photo','words','The north star.')`,
    [...Object.values(pilot!), PHOTO],
    pilot!.principal_id,
  );
  const target = (await call("bring", { token, item: PHOTO })).value.outcome.thingId;
  expect((await call("play_mute", { token: reader, personId: personaId })).error).toBe(false);
  expect((await call("write", { token, target, text: "Sail at dawn." })).value.outcome.status).toBe(
    "committed",
  );
  expect((await call("carry", { token, act: "drop", thingId: target })).value.outcome.status).toBe(
    "committed",
  );
  const play = async (token: string) => (await call("play", { token, target })).value;
  const opened = await play(reader);
  expect(JSON.stringify(opened)).not.toContain("Sail at dawn.");
  expect(JSON.stringify(opened)).not.toContain("The north star.");
  expect(opened.media.words).toBe("");
  expect((await play(token)).media.words).toBe("Written on it: “Sail at dawn.”\nThe north star.");
});
