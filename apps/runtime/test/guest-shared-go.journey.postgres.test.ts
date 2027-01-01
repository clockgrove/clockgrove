// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.9
// test-claim: A shared guest moves to another place and back, leaving its stale suggestions
//   refused, its departure seen and its round trip resumed from cursors, while a world command
//   naming another guest as actor is refused
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestScope, guestWorlds, poster, visitor } from "./guest-shared-world.js";

it("moves a guest between shared places only as itself, telling those it leaves and rejoins", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const open = await start("open", true);
  const { call, world } = open;
  const a = (await call("play_join")).value;
  const b = (await call("play_join")).value;
  const c = (await call("play_join")).value;

  // Neither subscription may observe the intermediate roster until the round trip is over.
  const resume = await Promise.all(
    ["visitor.left", "visitor.arrived"].map(async (name) => {
      const query = { name, arguments: { token: c.token }, delivery: "poll" } as const;
      const paused = await open.feed.subscribe(query);
      const cursor = paused.cursor;
      expect(cursor).not.toBeNull();
      await paused.cancel();
      return async () => {
        const poll = await open.feed.subscribe({ ...query, cursor });
        expect((await poll[Symbol.asyncIterator]().next()).value.data).toEqual({
          personId: a.personaId,
        });
        await poll.cancel();
      };
    }),
  );
  const gone = await call("go", { token: a.token, exit: "north" });
  expect(gone.value).toMatchObject({
    outcome: {
      status: "committed",
      placeId: "beacon.gallery",
      text: "You arrive in Chart gallery.",
    },
    look: { place: { id: "beacon.gallery", name: "Chart gallery" }, people: [] },
  });
  // Descriptions name people and places as look does; the ids travel only as structured fields.
  const guest = (personaId: string) =>
    `Guest ${personaId.slice("persona-guest-".length, "persona-guest-".length + 6)}`;
  const named = (category: string, personId: string, text: string) => ({
    category,
    text,
    personId,
    placeId: "beacon.hall",
  });
  // The Lantern room is reached only from the gallery: no look in the hall shows it, so what the
  // hall's guests are told never names it, by name or by id.
  const hidden = ["Lantern room", "beacon.tower"];
  const withoutIds = (reply: { perceived: string[]; items: { text?: string }[] }) => {
    const texts = [...reply.perceived, ...reply.items.flatMap(({ text }) => text ?? [])];
    for (const id of [a.personaId, b.personaId, c.personaId, "beacon.", ...hidden])
      expect(texts.filter((text) => text.includes(id))).toEqual([]);
  };
  const joins = [
    `${guest(b.personaId)} joined Lighthouse hall.`,
    `${guest(c.personaId)} joined Lighthouse hall.`,
  ];
  expect(gone.value.perceived).toEqual(expect.arrayContaining(joins));
  expect(gone.value.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining(named("join", b.personaId, joins[0]!)),
      expect.objectContaining(named("join", c.personaId, joins[1]!)),
    ]),
  );
  withoutIds(gone.value);
  const checkStaleSuggestions = async () => {
    const placeId = a.look.place.id;
    const action = { kind: "wait", placeId };
    expect(a.may.act).toContainEqual({ kind: "wait" });
    for (const reply of [
      await call("play_look", { token: a.token, placeId }),
      await call("play_act", { token: a.token, action }),
    ]) {
      expect(reply).toMatchObject({
        error: true,
        value: { status: 422, error: "unknown-id" },
      });
    }
  };
  const [afterDeparture] = await Promise.all([
    call("scene", { token: b.token }),
    checkStaleSuggestions(),
  ]);
  expect(afterDeparture.value.people).toEqual([visitor(c.personaId)]);
  for (const word of hidden) expect(JSON.stringify(afterDeparture.value)).not.toContain(word);
  // Up to the room the hall cannot see, and back down, before returning to the hall.
  expect((await call("go", { token: a.token, exit: "up" })).value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.tower",
    text: "You arrive in Lantern room.",
  });
  await call("go", { token: a.token, exit: "down" });
  await call("go", { token: a.token, exit: "south" });
  // A guest's token submits only its own visitor commands: a world command naming another
  // guest as its actor is refused before it reaches the journal.
  const post = poster(world.origin);
  const checkSpoof = async () => {
    // The shared space's scope the guest token was issued for, as the world's guest route names it.
    const scope = await guestScope(world.origin, a.token);
    const context = (
      (await (
        await post("/v1/runtime/visitors/state", { remember: false, version: 1, ...scope }, a.token)
      ).json()) as { command: Record<string, string> }
    ).command;
    const { tenantId, worldId, timelineId } = scope;
    const commandId = crypto.randomUUID();
    const spoofed = await post(
      "/v1/runtime/commands",
      {
        schemaVersion: 1,
        ...scope,
        routingEpoch: context.routingEpoch,
        authorityEpoch: context.authorityEpoch,
        command: encodeCanonicalNode({
          schemaVersion: 1,
          commandId,
          type: "world.weather.set",
          target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          expected: {},
          issuedAt: new Date().toISOString(),
          context: { version: 1, correlationId: `correlation-${commandId}`, requestId: commandId },
          attribution: {
            worldMembershipId: context.worldMembershipId,
            personaId: context.personaId,
            effectiveActorId: b.personaId,
            causalRootActionId: `action-${commandId}`,
          },
          payload: { schemaVersion: 1 },
        }),
      },
      a.token,
    );
    expect(spoofed.status).toBe(403);
  };
  const [caughtUp] = await Promise.all([
    call("wait", { token: c.token }),
    checkSpoof(),
    ...resume.map((check) => check()),
  ]);
  const roundTrip = [
    `${guest(a.personaId)} left Lighthouse hall.`,
    `${guest(a.personaId)} moved into Lighthouse hall.`,
  ];
  expect(caughtUp.value.perceived).toEqual(expect.arrayContaining(roundTrip));
  expect(caughtUp.value.items).toEqual(
    expect.arrayContaining(
      roundTrip.map((text) => expect.objectContaining(named("movement", a.personaId, text))),
    ),
  );
  withoutIds(caughtUp.value);
});
