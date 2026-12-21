import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const REFUSED = "This world does not let guests join its shared space.";

/** A lighthouse world, its visitors' policy letting guests into the shared space or not. */
async function startWorld(work: string, sharedGuests: boolean) {
  const pack = join(work, "lighthouse");
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  const game = { points: [{ id: "charts", when }], win: { points: ["charts"] } };
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    game,
    ...(sharedGuests && { sharedGuests }),
  }));
  for (const [name, bytes] of Object.entries(resources)) {
    await mkdir(dirname(join(pack, "resources", name)), { recursive: true });
    await writeFile(join(pack, "resources", name), bytes);
  }
  await writeFile(join(pack, "manifest.json"), encodeResource(manifest));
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
  const client = new Client({ name: "guest", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const { text } = (result.content as { text: string }[])[0]!;
    return { error: result.isError === true, text, value: JSON.parse(text) };
  };
  const close = async () => {
    await client.close();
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
  const [open, closed] = await Promise.all([
    startWorld(join(work, "open"), true),
    startWorld(join(work, "closed"), false),
  ]);
  onTestFinished(() => Promise.all([open.close(), closed.close()]).then(() => undefined));
  const { call, world } = open;

  // Without the opt-in, every shared tool refuses with the world's plain reason.
  for (const [name, args] of [
    ["shared_join", {}],
    ["shared_look", { token: "t" }],
    ["shared_go", { token: "t", exit: "north" }],
    ["shared_say", { token: "t", text: "Hi." }],
    ["shared_whisper", { token: "t", personId: "p", text: "Hi." }],
    ["shared_wait", { token: "t" }],
  ] as const) {
    const refused = await closed.call(name, args);
    expect(refused.error).toBe(true);
    expect(refused.text).toContain(REFUSED);
  }

  const a = (await call("shared_join")).value;
  const b = (await call("shared_join")).value;
  const c = (await call("shared_join")).value;
  expect(new Set([a.personaId, b.personaId, c.personaId]).size).toBe(3);
  expect(a.personaId).toMatch(/^persona-guest-/u);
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
  expect((await call("shared_look", { token: b.token })).value.people).toContainEqual({
    id: a.personaId,
    name: `Guest ${a.personaId.slice("persona-guest-".length, "persona-guest-".length + 6)}`,
  });

  const said = await call("shared_say", { token: a.token, text: "Hello there." });
  expect(said.value.outcome).toMatchObject({ status: "committed", placeId: "beacon.hall" });
  const heard = await call("shared_wait", { token: b.token });
  expect(heard.value.perceived).toContain(`${a.personaId} said: Hello there.`);
  // Read once: the next call reports only what happened since.
  expect((await call("shared_wait", { token: b.token })).value.perceived).toEqual([]);

  await call("shared_whisper", { token: a.token, personId: b.personaId, text: "Psst." });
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
  expect((await call("shared_wait", { token: a.token })).value.perceived).toContain(
    `${b.personaId} said: From B.`,
  );

  const gone = await call("shared_go", { token: a.token, exit: "north" });
  expect(gone.value).toMatchObject({
    outcome: { status: "committed", placeId: "beacon.gallery" },
    look: { place: { id: "beacon.gallery", name: "Chart gallery" }, people: [] },
  });
  expect((await call("shared_look", { token: b.token })).value.people).toEqual([
    { id: c.personaId, name: expect.stringMatching(/^Guest /u) },
  ]);

  // The journal attributes each guest's speech and movement to that guest's own persona.
  const response = await fetch(`${world.origin}/v1/runtime/journal`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${world.owner.credential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ schemaVersion: 1, ...world.scope }),
  });
  expect(response.status).toBe(200);
  const { events } = (await response.json()) as {
    events: { type: string; effectiveActorId: string }[];
  };
  const acts = (persona: string) =>
    events.filter(({ effectiveActorId }) => effectiveActorId === persona).map(({ type }) => type);
  expect(acts(a.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
  expect(acts(b.personaId)).toEqual(expect.arrayContaining(["VisitorTransition", "VisitorSpeech"]));
});
