import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  decodeVisitorReceipt,
  type VisitorAction,
  visitorRequest,
} from "../../../packages/client/src/index.js";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { bundleLocalWorker, type LocalWorldReady, runLocalWorld } from "../local/world.js";

function eventClient(name: string) {
  const feed = new EventsClientExtension();
  const client = new Client(
    { name, version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [feed] },
  );
  async function listen(name: string, args: Record<string, unknown>, delivery: "push" | "poll") {
    const subscription = await feed.subscribe({ name, arguments: args, delivery });
    expect(subscription.deliveryMode).toBe(delivery);
    const iterator = subscription[Symbol.asyncIterator]();
    return async (data: Record<string, unknown>, last = true) => {
      const event = await iterator.next();
      expect(event.done).toBe(false);
      expect(event.value.data).toEqual(data);
      if (last) await subscription.cancel();
    };
  }
  return { client, feed, listen };
}

const REFUSED = "This world does not let guests join its shared space.";

/**
 * A lighthouse world, its visitors' policy letting guests into the shared space or not; or, with
 * `pack`, a world with no visitor policy at all (so no private games).
 */
async function startWorld(
  work: string,
  workerScript: Promise<string>,
  sharedGuests: boolean,
  plain?: string,
) {
  const pack = plain ?? join(work, "lighthouse");
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  const game = { points: [{ id: "charts", when }], win: { points: ["charts"] } };
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    game,
    ...(sharedGuests && { sharedGuests }),
  }));
  for (const [name, bytes] of plain ? [] : Object.entries(resources)) {
    await mkdir(dirname(join(pack, "resources", name)), { recursive: true });
    await writeFile(join(pack, "resources", name), bytes);
  }
  if (!plain) await writeFile(join(pack, "manifest.json"), encodeResource(manifest));
  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const running = runLocalWorld(
    {
      pack,
      workerScript,
      port: 0,
      privateGameDirectory: join(work, "state"),
      sessionMs: 5 * 60_000,
    },
    ready.resolve,
    stop.promise,
  );
  const world = await Promise.race([ready.promise, running]);
  if (!world) throw new Error("Local world stopped before ready");
  // A guest has no credential: the SDK client speaks to the world's own /mcp with no auth at all.
  // A world with no private games answers its initialize with today's challenge, so its shared_*
  // calls go as bare (stateless) JSON-RPC.
  const { client, feed, listen } = eventClient("guest");
  if (!plain)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  const callTool = async (name: string, args: Record<string, unknown>) => {
    if (!plain) return client.callTool({ name, arguments: args });
    const response = await fetch(`${world.origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return ((await response.json()) as { result: Awaited<ReturnType<typeof client.callTool>> })
      .result;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await callTool(name, args);
    const { text } = (result.content as { text: string }[])[0]!;
    return { error: result.isError === true, text, value: JSON.parse(text) };
  };
  const close = async () => {
    if (!plain) await client.close();
    stop.resolve();
    await running;
  };
  return { world, call, close, client, feed, listen };
}

it("lets guests with no account play beside each other in a shared world that allows them", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "guest-shared-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(work);
  const [open, closed, plain] = await Promise.all([
    startWorld(join(work, "open"), workerScript, true),
    startWorld(join(work, "closed"), workerScript, false),
    startWorld(
      join(work, "plain"),
      workerScript,
      false,
      fileURLToPath(new URL("../../../worlds/playground", import.meta.url)),
    ),
  ]);
  onTestFinished(() =>
    Promise.all([open.close(), closed.close(), plain.close()]).then(() => undefined),
  );
  const { call, world } = open;

  // Without the opt-in, or with no visitor policy at all, every shared tool refuses with the
  // world's plain reason (never an authorization challenge).
  for (const [name, args] of [
    ["shared_join", {}],
    ["shared_look", { token: "t" }],
    ["shared_go", { token: "t", exit: "north" }],
    ["shared_say", { token: "t", text: "Hi." }],
    ["shared_whisper", { token: "t", personId: "p", text: "Hi." }],
    ["shared_wait", { token: "t" }],
    ["shared_retry", { token: "t", retry: "e30" }],
    ["shared_open", { token: "t", eventIds: ["event"] }],
  ] as const) {
    const replies = await Promise.all([closed.call(name, args), plain.call(name, args)]);
    for (const refused of replies) {
      expect(refused.error).toBe(true);
      expect(refused.text).toContain(REFUSED);
    }
  }

  const a = (await call("shared_join")).value;
  const b = (await call("shared_join")).value;
  expect(open.feed.supported).toBe(true);
  const catalog = (await open.feed.list()).events;
  for (const type of ["speech", "arrived", "left", "place", "outcome"]) {
    const descriptor = catalog.find(({ name }) => name === `visitor.${type}`);
    expect(descriptor?.delivery.toSorted()).toEqual(["poll", "push"]);
    expect(descriptor?.payloadSchema).toMatchObject({ type: "object" });
  }
  const [arrivalA, arrivalB] = await Promise.all([
    open.listen("visitor.arrived", { token: a.token }, "poll"),
    open.listen("visitor.arrived", { token: b.token }, "push"),
  ]);
  const c = (await call("shared_join")).value;
  await Promise.all([arrivalA({ personId: c.personaId }), arrivalB({ personId: c.personaId })]);
  expect(new Set([a.personaId, b.personaId, c.personaId]).size).toBe(3);
  expect(a.personaId).toMatch(/^persona-guest-/u);
  // A first join reports nothing from before it.
  expect(a.perceived).toEqual([]);
  // Joining again with its token resumes the same guest: no second visitor, no second cap place,
  // and what it perceived since its last call is reported, not dropped.
  await call("shared_say", { token: c.token, text: "Before the resume." });
  const resumed = (await call("shared_join", { token: a.token })).value;
  expect(resumed).toMatchObject({ token: a.token, personaId: a.personaId });
  expect(resumed.perceived).toContain(`${c.personaId} said: Before the resume.`);
  for (const joined of [a, resumed]) {
    expect(joined.howTo.trim()).not.toBe("");
    expect(joined.howTo.trim().split(/\s+/u).length).toBeLessThan(80);
    expect(joined.suggestions).toEqual([
      { kind: "look", placeId: "beacon.hall" },
      { kind: "wait", placeId: "beacon.hall" },
    ]);
    for (const suggestion of joined.suggestions) {
      expect(joined.look.actions).toContainEqual(suggestion);
      const { kind, placeId } = suggestion;
      expect(placeId).toBe(joined.look.place.id);
      const reply = await call(`shared_${kind}`, { token: joined.token, placeId });
      expect(reply.error).toBe(false);
      expect((reply.value.look ?? reply.value).place.id).toBe(placeId);
    }
  }
  const hall = (await call("shared_look", { token: a.token })).value;
  expect(hall).toMatchObject({
    place: { id: "beacon.hall", name: "Lighthouse hall" },
    exits: expect.arrayContaining([{ id: "north", name: "Chart gallery", to: "beacon.gallery" }]),
  });
  expect(hall.people.map(({ id }: { id: string }) => id).sort()).toEqual(
    [b.personaId, c.personaId].sort(),
  );
  expect(hall.actions).toEqual(
    expect.arrayContaining([
      { kind: "go", exit: "north" },
      { kind: "say" },
      { kind: "whisper", personId: b.personaId },
      { kind: "wait" },
    ]),
  );
  // The oil store's door is in sight, but its entry policy refuses visitors: no go is offered.
  expect(hall.exits).toContainEqual({ id: "east", name: expect.any(String), to: "beacon.store" });
  expect(hall.actions).not.toContainEqual({ kind: "go", exit: "east" });
  expect((await call("shared_look", { token: b.token })).value.people).toContainEqual({
    id: a.personaId,
    name: `Guest ${a.personaId.slice("persona-guest-".length, "persona-guest-".length + 6)}`,
  });

  const [poll, stream, bystander] = await Promise.all([
    open.listen("visitor.speech", { token: b.token }, "poll"),
    open.listen("visitor.speech", { token: b.token }, "push"),
    open.listen("visitor.speech", { token: c.token }, "poll"),
  ]);
  const said = await call("shared_say", { token: a.token, text: "Hello there." });
  expect(said.value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello there.",
  });
  const aloud = { kind: "say", speakerId: a.personaId, text: "Hello there." };
  await Promise.all([poll(aloud, false), stream(aloud, false), bystander(aloud, false)]);
  // The speaker's own words are its outcome, not something it perceived.
  expect(said.value.perceived).not.toContain(`${a.personaId} said: Hello there.`);
  const heard = await call("shared_wait", { token: b.token });
  expect(heard.value.perceived).toContain(`${a.personaId} said: Hello there.`);
  // Read once: the next call reports only what happened since.
  expect((await call("shared_wait", { token: b.token })).value.perceived).toEqual([]);

  const whisper = await call("shared_whisper", {
    token: a.token,
    personId: b.personaId,
    text: "Psst.",
  });
  expect(whisper.value.outcome.text).toBe(`You whispered to ${b.personaId}: Psst.`);
  const secret = { kind: "whisper", speakerId: a.personaId, text: "Psst." };
  await Promise.all([poll(secret), stream(secret)]);
  const whispered = `${a.personaId} whispered: Psst.`;
  expect((await call("shared_wait", { token: b.token })).value.perceived).toContain(whispered);
  const third = (await call("shared_wait", { token: c.token })).value.perceived;
  expect(third).toContain(`${a.personaId} said: Hello there.`);
  expect(third).not.toContain(whispered);

  // The runtime's own limits and ids: 512 characters of speech, people only by a listed id.
  const long = await call("shared_say", { token: a.token, text: "x".repeat(513) });
  expect(long.value.outcome.status).toBe("refused");
  const stranger = await call("shared_whisper", {
    token: a.token,
    personId: "persona-nobody",
    text: "Hi.",
  });
  expect(stranger).toMatchObject({ error: true, value: { error: "unknown-id" } });
  // A token acts only as its own guest; another string is no one.
  const forged = await call("shared_say", { token: `${b.token}x`, text: "As someone." });
  expect(forged.error).toBe(true);
  await call("shared_say", { token: b.token, text: "From B." });
  // The bystander's next event must skip the whisper, even when read after delivery.
  await bystander({ kind: "say", speakerId: b.personaId, text: "From B." });
  expect((await call("shared_wait", { token: a.token })).value.perceived).toContain(
    `${b.personaId} said: From B.`,
  );

  const gone = await call("shared_go", { token: a.token, exit: "north" });
  expect(gone.value).toMatchObject({
    outcome: {
      status: "committed",
      placeId: "beacon.gallery",
      text: "You arrive in Chart gallery.",
    },
    look: { place: { id: "beacon.gallery", name: "Chart gallery" }, people: [] },
  });
  for (const { kind, placeId } of a.suggestions) {
    expect(await call(`shared_${kind}`, { token: a.token, placeId })).toMatchObject({
      error: true,
      value: { status: 422, error: "unknown-id" },
    });
  }
  expect((await call("shared_look", { token: b.token })).value.people).toEqual([
    { id: c.personaId, name: expect.stringMatching(/^Guest /u) },
  ]);

  await call("shared_go", { token: a.token, exit: "south" });
  expect((await call("shared_wait", { token: c.token })).value.perceived).toEqual(
    expect.arrayContaining([
      `${a.personaId} left beacon.hall.`,
      `${a.personaId} moved into beacon.hall.`,
    ]),
  );

  // A guest's token submits only its own visitor commands: a world command naming another
  // guest as its actor is refused before it reaches the journal.
  const post = (path: string, body: unknown, token = a.token) =>
    fetch(`${world.origin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  // The shared space's scope the guest token was issued for, as the world's guest route names it.
  const issued = await fetch(`${world.origin}/v1/private-games/guest`, {
    headers: { authorization: `Bearer ${a.token}` },
  });
  const { scope } = (await issued.json()) as { scope: Record<string, string> };
  const context = (await (
    await post("/v1/runtime/visitors/context", { version: 1, ...scope })
  ).json()) as Record<string, string>;
  const { tenantId, worldId, timelineId } = scope;
  const commandId = crypto.randomUUID();
  const spoofed = await post("/v1/runtime/commands", {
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
  });
  expect(spoofed.status).toBe(403);

  expect(open.client.getInstructions()).toContain(
    "lead with what matters to this player and cite the items you draw on by their eventIds",
  );
  // The last shared_wait caught c up after a returned to the hall.
  const mover = a;
  const speaker = b;
  const away = c;
  // Generate background traffic through visitor commands without a look and feed read per act.
  const visitor = (token: string, identity: Record<string, string>) => {
    return async (action: VisitorAction) => {
      const { body } = visitorRequest(decodeBrowserScope(scope), identity, action);
      const response = await post("/v1/runtime/commands", body, token);
      const receipt = decodeVisitorReceipt(await response.json());
      identity.partitionRevision = receipt.revision;
      return receipt.commandId;
    };
  };
  const move = visitor(mover.token, context);
  const speakerContext = await post(
    "/v1/runtime/visitors/context",
    { version: 1, ...scope },
    speaker.token,
  );
  const say = visitor(speaker.token, (await speakerContext.json()) as Record<string, string>);
  let firstMove: string | undefined;
  const expected: { category: string; text: string }[] = [];
  for (let step = 0; step < 40; step++) {
    const north = step % 2 === 0;
    const id = await move({ kind: "move", exit: north ? "north" : "south" });
    firstMove ??= id;
    expected.push({
      category: "movement",
      text: `${mover.personaId} ${north ? "left" : "moved into"} beacon.hall.`,
    });
  }
  const whisperText = "Meet me at the jetty at dusk";
  for (let line = 0; line < 30; line++) {
    if (line === 15) {
      await say({
        kind: "whisper",
        recipient: { kind: "persona", personaId: away.personaId },
        text: whisperText,
      });
      expected.push({
        category: "whisper",
        text: `${speaker.personaId} whispered: ${whisperText}`,
      });
    }
    await say({ kind: "say", text: `Nearby ${line}` });
    expected.push({ category: "say", text: `${speaker.personaId} said: Nearby ${line}` });
  }
  const newcomers = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const { personaId } = (await call("shared_join")).value;
    newcomers.add(personaId);
    expected.push({ category: "join", text: `${personaId} joined beacon.hall.` });
  }
  const returned = (await call("shared_join", { token: away.token })).value;
  type JournalEvent = {
    type: string;
    effectiveActorId: string;
    eventId: string;
    partitionSequence: string;
    commandId: string;
  };
  const events: JournalEvent[] = [];
  for (let before: string | null | undefined; before !== null; ) {
    const response = await fetch(`${world.origin}/v1/runtime/journal`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${world.owner.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        schemaVersion: 1,
        ...world.scope,
        ...(before !== undefined && { beforeSequence: before }),
      }),
    });
    expect(response.status).toBe(200);
    const page = (await response.json()) as {
      events: JournalEvent[];
      beforeSequence: string | null;
    };
    events.push(...page.events);
    before = page.beforeSequence;
  }
  events.sort((a, b) => Number(a.partitionSequence) - Number(b.partitionSequence));
  const start = events.findIndex((event) => event.commandId === firstMove);
  expect(start).toBeGreaterThan(0);
  const sources = events
    .slice(start)
    .filter(
      ({ type, effectiveActorId: actor }) =>
        (type === "VisitorTransition" && (actor === mover.personaId || newcomers.has(actor))) ||
        (type === "VisitorSpeech" && actor === speaker.personaId),
    );
  expect(sources).toHaveLength(76);
  expect(returned.items).toEqual(
    expected.map((item, index) => ({ ...item, eventIds: [sources[index]!.eventId] })),
  );
  const index = expected.findIndex((item) => item.category === "whisper");
  const eventId = sources[index]!.eventId;
  const openItem = async (token: string) =>
    (await call("shared_open", { token, eventIds: [eventId] })).value.events;
  await say({ kind: "say", text: "Still unread" });
  expect(await openItem(away.token)).toEqual([
    {
      ...expected[index],
      eventId,
      why: { reasonCode: "direct-target", modality: "sound", causes: [] },
    },
  ]);
  await call("shared_wait", { token: mover.token });
  expect(await openItem(mover.token)).toEqual([]);
  expect((await call("shared_wait", { token: away.token })).value.perceived).toEqual([
    `${speaker.personaId} said: Still unread`,
  ]);
  // Check attribution independently of the background traffic.
  const acts = (persona: string) =>
    events
      .slice(0, start)
      .filter(({ effectiveActorId }) => effectiveActorId === persona)
      .map(({ type }) => type);
  expect(acts(a.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
  expect(acts(b.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));

  const { gameId, token } = (await call("start_game")).value;
  const other = (await call("start_game")).value;
  await expect(
    open.listen("visitor.outcome", { gameId, token: other.token }, "poll"),
  ).rejects.toMatchObject({ kind: "forbidden" });
  await expect(
    open.listen("visitor.outcome", { gameId, token: world.owner.credential }, "poll"),
  ).rejects.toMatchObject({ kind: "forbidden" });

  const state = join(work, "open", "state");
  const [directory] = await readdir(state);
  using db = new DatabaseSync(join(state, directory!, "games.sqlite"));
  const activity = db.prepare(`
    SELECT expires_at, (SELECT count(*) FROM game_calls WHERE game_id = games.id) AS calls,
      (SELECT count(*) FROM read_audit WHERE game_id = games.id) AS reads
    FROM games WHERE id = ?
  `);
  const baseline = activity.get(gameId);
  expect(baseline).toBeDefined();
  const capped = { gameId: other.gameId, token: other.token };
  const [gamePoll, gameStream, endPoll] = await Promise.all([
    open.listen("visitor.outcome", { gameId, token }, "poll"),
    open.listen("visitor.outcome", { gameId, token }, "push"),
    open.listen("visitor.outcome", capped, "poll"),
  ]);
  expect(activity.get(gameId)).toEqual(baseline);
  // Reproduce turn exhaustion without playing every turn. The answer still says "playing".
  db.prepare("UPDATE games SET status = 'ended' WHERE id = ?").run(capped.gameId);
  await expect(open.listen("visitor.speech", capped, "poll")).rejects.toMatchObject({
    kind: "forbidden",
  });
  const win = await call("act", { gameId, token, action: { kind: "move", exit: "north" } });
  expect(win.value.outcome).toBe("won");
  await Promise.all([
    gamePoll({ outcome: "won" }),
    gameStream({ outcome: "won" }),
    endPoll({ outcome: "ended" }),
  ]);

  await expect(open.listen("visitor.place", { gameId, token }, "poll")).rejects.toMatchObject({
    kind: "forbidden",
  });

  const signed = eventClient("signed");
  const credential = world.owner.credential;
  await signed.client.connect(
    new StreamableHTTPClientTransport(new URL(world.mcpUrl), {
      authProvider: { token: async () => credential },
    }),
  );
  try {
    const speech = (await signed.feed.list()).events.find(({ name }) => name === "visitor.speech");
    expect(speech?.delivery.toSorted()).toEqual(["poll", "push", "webhook"]);
    const member = (await (
      await post("/v1/runtime/visitors/context", { version: 1, ...scope }, credential)
    ).json()) as Record<string, string>;
    const joinId = crypto.randomUUID();
    const joined = await post(
      "/v1/runtime/commands",
      {
        schemaVersion: 1,
        ...scope,
        routingEpoch: member.routingEpoch,
        authorityEpoch: member.authorityEpoch,
        command: encodeCanonicalNode({
          schemaVersion: 1,
          commandId: joinId,
          type: "visitor.join",
          target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          expected: {},
          issuedAt: new Date().toISOString(),
          context: { version: 1, correlationId: `correlation-${joinId}`, requestId: joinId },
          attribution: {
            worldMembershipId: member.worldMembershipId,
            personaId: member.personaId,
            effectiveActorId: member.personaId,
            causalRootActionId: `action-${joinId}`,
          },
          payload: { schemaVersion: 1 },
        }),
      },
      credential,
    );
    expect(joined.status).toBe(200);
    const [memberPoll, memberStream] = await Promise.all([
      signed.listen("visitor.speech", scope, "poll"),
      signed.listen("visitor.speech", scope, "push"),
    ]);
    await call("shared_say", { token: b.token, text: "Welcome." });
    const greeting = { kind: "say", speakerId: b.personaId, text: "Welcome." };
    await Promise.all([memberPoll(greeting), memberStream(greeting)]);
  } finally {
    await signed.client.close();
  }
});
