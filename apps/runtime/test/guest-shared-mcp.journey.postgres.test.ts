import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const REFUSED = "This world does not let guests join its shared space.";

/**
 * A lighthouse world, its visitors' policy letting guests into the shared space or not; or, with
 * `pack`, a world with no visitor policy at all (so no private games).
 */
async function startWorld(work: string, sharedGuests: boolean, plain?: string) {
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
    { pack, port: 0, privateGameDirectory: join(work, "state"), sessionMs: 5 * 60_000 },
    ready.resolve,
    stop.promise,
  );
  const world = await Promise.race([ready.promise, running]);
  if (!world) throw new Error("Local world stopped before ready");
  // A guest has no credential: the SDK client speaks to the world's own /mcp with no auth at all.
  // A world with no private games answers its initialize with today's challenge, so its shared_*
  // calls go as bare (stateless) JSON-RPC.
  const client = new Client({ name: "guest", version: "1.0.0" });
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
  return { world, call, close };
}

it("lets guests with no account play beside each other in a shared world that allows them", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "guest-shared-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const [open, closed, plain] = await Promise.all([
    startWorld(join(work, "open"), true),
    startWorld(join(work, "closed"), false),
    startWorld(
      join(work, "plain"),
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
  ] as const) {
    for (const shut of [closed, plain]) {
      const refused = await shut.call(name, args);
      expect(refused.error).toBe(true);
      expect(refused.text).toContain(REFUSED);
    }
  }

  /** A guest's own visitor commands, submitted straight to the runtime as a client builds them. */
  const visitorCommands = async (token: string) => {
    const post = (path: string, body: unknown) =>
      fetch(`${world.origin}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const issued = await fetch(`${world.origin}/v1/private-games/guest`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const { scope } = (await issued.json()) as { scope: Record<string, string> };
    const context = (await (
      await post("/v1/runtime/visitors/context", { version: 1, ...scope })
    ).json()) as Record<string, string>;
    const { tenantId, worldId, timelineId } = scope;
    return async (kind: string, payload: Record<string, unknown>) => {
      const commandId = crypto.randomUUID();
      const response = await post("/v1/runtime/commands", {
        schemaVersion: 1,
        ...scope,
        requireVisitorIdentity: true,
        routingEpoch: context.routingEpoch,
        authorityEpoch: context.authorityEpoch,
        command: encodeCanonicalNode({
          schemaVersion: 1,
          commandId,
          type: `visitor.${kind}`,
          target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          expected: {},
          issuedAt: new Date().toISOString(),
          context: { version: 1, correlationId: `correlation-${commandId}`, requestId: commandId },
          attribution: {
            worldMembershipId: context.worldMembershipId,
            personaId: context.personaId,
            effectiveActorId: context.personaId,
            causalRootActionId: `action-${commandId}`,
          },
          payload: { schemaVersion: 1, ...payload },
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
  };

  const a = (await call("shared_join")).value;
  const b = (await call("shared_join")).value;
  const c = (await call("shared_join")).value;
  expect(new Set([a.personaId, b.personaId, c.personaId]).size).toBe(3);
  expect(a.personaId).toMatch(/^persona-guest-/u);
  // Joining again with its token resumes the same guest: no second visitor, no second cap place.
  expect((await call("shared_join", { token: a.token })).value).toMatchObject({
    token: a.token,
    personaId: a.personaId,
  });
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

  const said = await call("shared_say", { token: a.token, text: "Hello there." });
  expect(said.value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello there.",
  });
  // The speaker's own words are its outcome, not something it perceived.
  expect(said.value.perceived).not.toContain(`${a.personaId} said: Hello there.`);
  const heard = await call("shared_wait", { token: b.token });
  expect(heard.value.perceived).toContain(`${a.personaId} said: Hello there.`);
  // Read once: the next call reports only what happened since.
  expect((await call("shared_wait", { token: b.token })).value.perceived).toEqual([]);

  // However much the world does between two calls (here more than a scene feed's replay window of
  // speech, submitted straight to the runtime as C), speech is perceived on the listener's next call.
  await call("shared_say", { token: a.token, text: "Before the crowd." });
  const crowd = await visitorCommands(c.token);
  const lines = Array.from({ length: 130 }, (_, n) => `Crowd ${n}.`);
  for (let n = 0; n < lines.length; n += 10) {
    const batch = lines.slice(n, n + 10).map((text) => crowd("say", { text }));
    expect(await Promise.all(batch)).toEqual(batch.map(() => 200));
  }
  const after = (await call("shared_wait", { token: b.token })).value.perceived;
  expect(after[0]).toBe(`${a.personaId} said: Before the crowd.`);
  expect(after.slice(1).sort()).toEqual(lines.map((text) => `${c.personaId} said: ${text}`).sort());

  const whisper = await call("shared_whisper", {
    token: a.token,
    personId: b.personaId,
    text: "Psst.",
  });
  expect(whisper.value.outcome.text).toBe(`You whispered to ${b.personaId}: Psst.`);
  const whispered = `${a.personaId} whispered: Psst.`;
  expect((await call("shared_wait", { token: b.token })).value.perceived).toContain(whispered);
  const third = (await call("shared_wait", { token: c.token })).value.perceived;
  // C's own crowd of speech is its own act, never something it perceived.
  expect(third).not.toContain(`${c.personaId} said: Crowd 0.`);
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
  expect((await call("shared_look", { token: b.token })).value.people).toEqual([
    { id: c.personaId, name: expect.stringMatching(/^Guest /u) },
  ]);

  // A guest's token submits only its own visitor commands: a world command naming another
  // guest as its actor is refused before it reaches the journal.
  const post = (path: string, body: unknown) =>
    fetch(`${world.origin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" },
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

  // The journal attributes each guest's speech and movement to that guest's own persona.
  const events: { type: string; effectiveActorId: string }[] = [];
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
      events: { type: string; effectiveActorId: string }[];
      beforeSequence: string | null;
    };
    events.push(...page.events);
    before = page.beforeSequence;
  }
  const acts = (persona: string) =>
    events.filter(({ effectiveActorId }) => effectiveActorId === persona).map(({ type }) => type);
  expect(acts(a.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
  expect(acts(b.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
});
