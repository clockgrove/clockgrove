// test-tier: 1
// test-seconds: 45
// test-claim: Living MCP events replay a player's look and seat notices, and stop with access.
// test-reason: Poll, push, waiting and reconnection share a real town and a private world.
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds, journalOf, poster } from "./guest-shared-world.js";

it("follows only the player's items and endings across disconnects", { timeout: 60_000 }, async ({
  onTestFinished,
}) => {
  const town = await (await guestWorlds(onTestFinished))("events", true, undefined, {
    time: "either",
    policy: ({ entities }) => ({
      fire: true,
      actLengths: { pickup: 0, light: 0, move: 0 },
      entities: entities.map((item) =>
        item.id === "beacon.hammer" ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      standingSounds: [
        {
          id: "hum",
          spaceId: "beacon.gallery",
          radius: 1,
          silentWhenBurningIn: ["beacon.hall"],
          description: "A low hum",
          fromByExit: { north: "from the north." },
          stopped: "The hum stops.",
          returned: "The hum returns.",
        },
      ],
      games: [
        {
          id: "climb",
          name: "Climb",
          about: "Climb to the gallery.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          endings: [
            {
              id: "up",
              name: "Up",
              how: "Go north.",
              says: "At the top.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "win",
            },
          ],
        },
      ],
    }),
  });
  const { feed, world, call } = town;
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    expect(result.error, name).toBe(false);
    return result.value;
  };
  const act = async (token: string, action: object) => {
    const { outcome } = await ask("play_act", { token, action });
    expect(outcome.status, JSON.stringify(action)).toBe("committed");
  };
  const query = (token: string, name = "visitor.perception") => ({
    name,
    arguments: { token },
    delivery: "poll" as const,
  });
  const page = async (token: string, name: string, cursor: string | null) => {
    const scope = await guestScope(world.origin, token);
    const response = await poster(world.origin)(
      "/v1/runtime/visitors/events",
      { scope: { version: 1, ...scope }, name, cursor, maxEvents: 1 },
      token,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { cursor: string; events: { data: unknown }[] };
  };
  const { token } = await ask("play_join");
  const stream = await feed.subscribe({ ...query(token), delivery: "push" });
  const cursor = stream.cursor;
  expect(cursor).not.toBeNull();
  const other = await ask("play_join");
  const first = (await stream[Symbol.asyncIterator]().next()).value.data;
  await stream.cancel();
  expect(first).toMatchObject({ personId: other.personaId });
  const forbidden = { kind: "forbidden" };
  await expect(feed.subscribe({ ...query(other.token), cursor })).rejects.toMatchObject(forbidden);
  await expect(feed.subscribe(query(token + "x"))).rejects.toMatchObject(forbidden);
  const follow = async (after: number, waitMs = 0) =>
    ask("play_view_perceptions", { token, after, waitMs });
  const start = await follow(0);
  const waiting = follow(start.next, 10000);
  const text = "Listen for the bell.";
  await act(other.token, { kind: "say", text });
  const heard = await waiting;
  expect(heard.speech).toMatchObject([{ text }]);
  const began = Date.now();
  expect(await follow(heard.next, 300)).toMatchObject({ items: [], next: heard.next });
  // Allow one local HTTP round trip outside the server wait.
  expect(Date.now() - began).toBeLessThan(500);
  const third = await ask("play_join");
  const beforeWhisper = await follow(heard.next);
  await act(other.token, { kind: "whisper", personId: third.personaId, text: "Between us." });
  // A bystander sees the gesture, but never the private speech.
  expect(await follow(beforeWhisper.next)).toMatchObject({
    items: [
      {
        category: "gesture",
        personId: other.personaId,
        text: expect.stringContaining("whispers to"),
      },
    ],
    speech: [],
    next: beforeWhisper.next + 1,
  });
  await act(other.token, { kind: "carry", act: "pickup", thingId: "beacon.hammer" });
  await act(other.token, { kind: "light", target: "beacon.hammer" });
  await act(other.token, { kind: "go", exit: "north" });
  const look = await ask("play_look", { token });
  expect(look.items[0]).toEqual(first);
  expect(JSON.stringify(look.items)).not.toContain("Between us.");
  expect(look.items).toContainEqual(
    expect.objectContaining({
      category: "hearing",
      change: expect.objectContaining({ sound: "A low hum" }),
    }),
  );
  expect(look.items.length).toBeGreaterThanOrEqual(4);
  let after = cursor;
  for (const item of look.items) {
    const next = await page(token, "visitor.perception", after);
    expect(next.events.map((e) => e.data)).toEqual([item]);
    after = next.cursor;
  }
  expect((await page(token, "visitor.perception", after)).events).toEqual([]);
  const privatePlayer = await ask("play_start", { entry: "one", time: "play" });
  const outsider = await page(other.token, "visitor.outcome", null);
  for (const player of [token, privatePlayer.token]) {
    const options = query(player, "visitor.outcome");
    const paused = await feed.subscribe(options);
    const before = paused.cursor;
    await paused.cancel();
    const live = await town.listen(options.name, options.arguments, "push");
    await act(player, { kind: "game-start", game: "climb" });
    await act(player, { kind: "go", exit: "north" });
    await live({ outcome: "won" });
    const resumed = await feed.subscribe({ ...options, cursor: before });
    const iterator = resumed[Symbol.asyncIterator]();
    expect((await iterator.next()).value.data).toEqual({ outcome: "won" });
    // The SDK acknowledges a processed item on the next pull.
    const quiet = iterator.next();
    const end = resumed.cursor;
    expect(end).not.toBe(before);
    await resumed.cancel();
    expect((await quiet).done).toBe(true);
    expect((await page(player, options.name, end)).events).toEqual([]);
  }
  expect((await page(other.token, "visitor.outcome", outsider.cursor)).events).toEqual([]);
  const leaving = await feed.subscribe(query(other.token));
  await ask("play_leave", { token: other.token });
  await expect(leaving[Symbol.asyncIterator]().next()).rejects.toMatchObject(forbidden);
  await leaving.cancel();
  const revoked = await feed.subscribe(query(token));
  await adminSql(
    town.fixture!.environment,
    "UPDATE clockgrove_management.identity_links SET revoked_at=now() WHERE principal_id LIKE 'guest:%'",
  );
  await expect(revoked[Symbol.asyncIterator]().next()).rejects.toMatchObject(forbidden);
  await revoked.cancel();
});

it("replays a personal ending once in a world with separate places", async ({ onTestFinished }) => {
  const running = await (await guestWorlds(onTestFinished))("places", true, undefined, {
    time: "play",
    elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
    facts: [
      { subject: "beacon.axe-01", fact: "heat", value: "burning", status: "sealed" },
      { subject: "beacon.axe-01", fact: "material", value: "oak" },
    ],
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall"] },
        { placeId: "beacon.above", spaces: ["beacon.store", "beacon.tower"] },
      ],
    },
    policy: {
      fire: true,
      standingSounds: [
        {
          id: "tick",
          entityId: "beacon.hammer",
          radius: 0,
          description: "A ticking hammer",
          stopped: "The ticking stops.",
          returned: "The ticking returns.",
        },
      ],
      games: [
        {
          id: "visit",
          name: "Visit",
          about: "Visit the gallery.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          turns: {
            acts: ["take"],
            pieces: ["beacon.hammer"],
            leaveOnExit: false,
            phases: [{ rule: "ordered", id: "choose", end: { count: 1 } }],
          },
          endings: [
            {
              id: "there",
              name: "There",
              how: "Go north.",
              says: "You arrived.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "neither",
            },
          ],
        },
      ],
    },
  });
  const { call, feed } = running;
  const { token } = (await call("play_join")).value;
  const options = { name: "visitor.outcome", arguments: { token }, delivery: "poll" } as const;
  const before = await feed.subscribe(options);
  const cursor = before.cursor;
  await before.cancel();
  const follow = async (after: number) =>
    (await call("play_view_perceptions", { token, after })).value;
  const start = await follow(0);
  const personal = await feed.subscribe({ ...options, name: "visitor.perception" });
  const received = personal[Symbol.asyncIterator]();
  for (const action of [
    { kind: "game-start", game: "visit" },
    { kind: "go", exit: "north" },
  ]) {
    expect((await call("play_act", { token, action })).value.outcome).toMatchObject({
      status: "committed",
    });
  }
  const items = await follow(start.next);
  expect(items.items).toContainEqual(
    expect.objectContaining({
      category: "turn",
      private: true,
      text: "It is your turn in Visit.",
    }),
  );
  expect(items.items).toContainEqual(
    expect.objectContaining({
      text: expect.stringContaining("You hear fire crackling through the south exit."),
    }),
  );
  for (const item of items.items) expect((await received.next()).value.data).toEqual(item);
  await personal.cancel();
  expect(items.items.filter((item: { private?: true }) => item.private)).toContainEqual({
    category: "game",
    private: true,
    text: "You arrived. You neither won nor lost.",
    eventIds: [expect.any(String)],
  });
  expect((await follow(items.next)).items).toEqual([]);
  await call("play_look", { token });
  const paused = await feed.subscribe({ ...options, name: "visitor.perception" });
  const checkpoint = paused.cursor;
  await paused.cancel();
  const other = (await call("play_join")).value;
  for (const action of [
    { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
    { kind: "go", exit: "north" },
  ])
    expect((await call("play_act", { token: other.token, action })).value.outcome.status).toBe(
      "committed",
    );
  const downstairs = (await call("play_look", { token })).value.items;
  expect(downstairs).toContainEqual(
    expect.objectContaining({
      category: "hearing",
      change: expect.objectContaining({ sound: "A ticking hammer", kind: "sound-returned" }),
    }),
  );
  const crossing = (await call("play_act", { token, action: { kind: "go", exit: "up" } })).value;
  expect(crossing.outcome).toMatchObject({
    status: "committed",
    crossing: { spaceId: "beacon.store" },
  });
  const journal = journalOf(running);
  await expect
    .poll(async () => (await journal.events()).map(({ type }) => type))
    .toContain("place.arrived");
  expect((await call("play_look", { token: crossing.token })).value.look.place.id).toBe(
    "beacon.tower",
  );
  const upstairs = (
    await call("play_view_perceptions", { token: crossing.token, after: start.next })
  ).value;
  expect(upstairs.items.slice(0, items.items.length)).toEqual(items.items);
  const resumed = await feed.subscribe({
    ...options,
    name: "visitor.perception",
    arguments: { token: crossing.token },
    cursor: checkpoint,
  });
  const stream = resumed[Symbol.asyncIterator]();
  for (const item of downstairs) expect((await stream.next()).value.data).toEqual(item);
  await resumed.cancel();
  const replay = await feed.subscribe({ ...options, arguments: { token: crossing.token }, cursor });
  expect((await replay[Symbol.asyncIterator]().next()).value.data).toEqual({ outcome: "ended" });
  await replay.cancel();
});
