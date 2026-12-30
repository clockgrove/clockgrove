// test-tier: 1
// test-seconds: 8.7
// test-claim: A person starts a private world over /mcp or HTTP and passes on an invitation to play or only to watch; a watcher can do no act, a player may leave and return, and the pack's one player limit holds there as in the town.
// test-reason: Entry crosses the MCP tools, guest tokens, HTTP routes and the database's own admission.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { eventClient, guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("starts a world by /mcp and HTTP, and lets in only whom its entry says", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, {
    policy: { maximumPlayers: 2 },
  });
  const post = poster(world.origin);

  const guest = (await call("start_world", { key: "first" })).value.token;
  // The pack says nothing of time, so it runs on its own in every world started here.
  expect(await call("start_world", { token: guest, key: "first", time: "play" })).toMatchObject({
    error: true,
    value: { status: 409, error: "time-not-offered" },
  });
  const mine = await call("start_world", { token: guest, key: "first" });
  expect(mine).toMatchObject({ error: false, value: { entry: "invited" } });
  const { token, invitation, world: named } = mine.value;
  expect(named.worldId).not.toBe(world.scope.worldId);
  expect(await guestScope(world.origin, token)).toEqual(named);

  // The same key answers with the same world, and a new invitation in place of the last.
  const again = await call("start_world", { key: "first", token });
  expect(again.value.world).toEqual(named);
  expect(again.value.invitation).not.toBe(invitation);
  expect(await call("enter_world", { invitation })).toMatchObject({
    error: true,
    value: { status: 403, error: "not-invited" },
  });

  // Only the invited come in: neither the world's ID nor a token that names it is enough.
  const stranger = await call("enter_world", { worldId: named.worldId });
  expect(stranger).toMatchObject({ error: true, value: { error: "not-invited" } });
  const forged = await post("/v1/private-games/guest", { world: named }, stranger.value.token);
  const { token: bound } = (await forged.json()) as { token: string };
  expect(await call("shared_join", { token: bound })).toMatchObject({
    error: true,
    value: { status: 403, error: "guests-not-shared" },
  });

  const sql = truthOf(fixture as never);
  const idleSince = () =>
    sql(`SELECT at_ms FROM clockgrove_birth.owner_events
         WHERE world_id='${named.worldId}' AND kind='idle' AND until_ms IS NULL`);
  const beforeJoin = await idleSince();
  const friend = await call("enter_world", { invitation: again.value.invitation });
  expect(friend).toMatchObject({ error: false, value: { as: "play", world: named } });
  expect(Number(await idleSince())).toBeGreaterThan(Number(beforeJoin));
  // Everyone in one world: the friend, who came once play had begun, is heard by its keeper.
  await call("shared_say", { token: friend.value.token, text: "I found the way." });
  const heard = await call("shared_wait", { token });
  expect(heard.value.speech).toMatchObject([{ text: "I found the way." }]);
  const people = (await call("shared_look", { token })).value.people;
  expect(people).toHaveLength(1);

  // One guest, one key and the same words in two worlds are two acts, each said where it was said.
  const words = { text: "The same words.", key: "same" };
  const inMine = (await call("enter_world", { token, worldId: named.worldId })).value.token;
  const townToken = (
    (await (await post("/v1/private-games/guest", { world: world.scope }, token)).json()) as {
      token: string;
    }
  ).token;
  await call("shared_join", { token: townToken });
  expect((await call("shared_say", { token: townToken, ...words })).value.outcome).toMatchObject({
    status: "committed",
  });
  await call("shared_wait", { token: friend.value.token });
  await call("shared_say", { token: inMine, ...words });
  expect((await call("shared_wait", { token: friend.value.token })).value.speech).toMatchObject([
    { text: words.text },
  ]);
  await call("shared_leave", { token: townToken });

  // The pack's two players are in, as in any of its worlds; a watcher takes no player's place.
  const beforeRefusal = await idleSince();
  const third = await call("enter_world", { invitation: again.value.invitation });
  expect(third).toMatchObject({ error: true, value: { error: "world-full" } });
  expect(await idleSince()).toBe(beforeRefusal);
  const inviting = await call("invite_to_world", { token, kind: "watch" });
  expect(await call("invite_to_world", { token: friend.value.token })).toMatchObject({
    error: true,
    value: { error: "not-yours" },
  });
  const watcher = await call("enter_world", { invitation: inviting.value.invitation });
  expect(watcher).toMatchObject({ error: false, value: { as: "watch", look: { watching: true } } });
  const watching = watcher.value.token;
  expect(watcher.value.look.people).toHaveLength(2);
  await call("shared_say", { token, text: "Someone is watching." });
  const perceived = (await call("shared_wait", { token: watching })).value;
  expect(perceived.speech).toMatchObject([{ text: "Someone is watching." }]);
  // They may cite what they perceived, and nothing from before they came.
  const opened = async (eventIds: string[]) =>
    (await call("shared_open", { token: watching, eventIds })).value;
  const [seen] = perceived.items[0].eventIds;
  expect((await opened([seen])).events).toMatchObject([{ eventId: seen }]);
  expect((await opened([heard.value.items[0].eventIds[0]])).events).toEqual([]);
  for (const [tool, args] of [
    ["shared_join", {}],
    ["shared_say", { text: "May I?" }],
    ["shared_go", { exit: "north" }],
    ["shared_attempt", { text: "Open the door." }],
  ] as const)
    expect(await call(tool, { token: watching, ...args }), tool).toMatchObject({ error: true });
  const said = await post(
    "/v1/runtime/say",
    { version: 1, ...named, text: "May I?", requestId: "watch-1" },
    watching,
  );
  expect(said.ok).toBe(false);
  expect(await call("shared_leave", { token: watching })).toMatchObject({ error: false });
  expect(await call("shared_look", { token: watching })).toMatchObject({ error: true });

  // Leaving gives up the place, and a player may come back.
  const left = await call("shared_leave", { token: friend.value.token });
  expect(left.value.outcome).toMatchObject({ status: "committed" });
  expect((await call("shared_look", { token })).value.people).toEqual([]);
  expect(await guestScope(world.origin, third.value.token)).toEqual(world.scope);
  expect(
    await call("enter_world", { token: third.value.token, invitation: again.value.invitation }),
  ).toMatchObject({ error: false, value: { world: named } });
  expect(await call("shared_join", { token: friend.value.token })).toMatchObject({
    error: true,
    value: { error: "world-full" },
  });

  // Over HTTP, for a signed-in person: a world for one, and a world for anyone.
  const { credential } = world.player;
  const begin = async (entry: string) =>
    (
      await post(
        "/v1/runtime/private-worlds/start",
        { version: 1, ...world.scope, key: entry, entry },
        credential,
      )
    ).json() as Promise<{ world: Record<string, string>; invitation?: string }>;
  const alone = await begin("one");
  expect(alone.invitation).toBeUndefined();
  const invited = await post(
    "/v1/runtime/private-worlds/invite",
    { version: 1, ...alone.world },
    credential,
  );
  expect(invited.status).toBe(409);
  expect(await call("enter_world", { worldId: alone.world.worldId })).toMatchObject({
    error: true,
  });
  const open = await begin("anyone");
  expect(await call("enter_world", { worldId: open.world.worldId })).toMatchObject({
    error: false,
    value: { as: "play", entry: "anyone" },
  });

  // Over the signed-in /mcp, which is the town owner's here: a world for one, and why others stay out.
  const { client } = eventClient("person");
  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${world.owner.credential}` } },
    }),
  );
  const signedIn = async (name: string, args: object) => {
    const { content } = await client.callTool({
      name,
      arguments: { version: 1, ...world.scope, ...args },
    });
    return JSON.parse((content as { text: string }[])[0]!.text);
  };
  const owned = await signedIn("world_start", { key: "one", entry: "one" });
  expect(owned).toMatchObject({ ok: true, value: { as: "play", entry: "one" } });
  expect(await signedIn("world_invite", owned.value.world)).toMatchObject({
    code: "operation_refused",
    reason: "This world was started for one person alone.",
  });
  expect(await signedIn("world_enter", { invitation })).toMatchObject({
    code: "authorization_refused",
    reason: "That invitation was withdrawn. Ask for a new one.",
  });
}, 120_000);
