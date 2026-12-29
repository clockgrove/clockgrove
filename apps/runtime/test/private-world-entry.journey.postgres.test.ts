// test-tier: 1
// test-seconds: 8.7
// test-claim: A person starts a private world over /mcp or HTTP and passes on an invitation to play or only to watch; a watcher can do no act, a player may leave and return, and the pack's one player limit holds there as in the town.
// test-reason: Entry crosses the MCP tools, guest tokens, HTTP routes and the database's own admission.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { eventClient, guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("starts a world by /mcp and HTTP, and lets in only whom its entry says", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("town", true, undefined, { policy: { maximumPlayers: 2 } });
  const post = poster(world.origin);

  // The pack says nothing of time, so it runs on its own in every world started here.
  expect(await call("start_world", { key: "first", time: "play" })).toMatchObject({
    error: true,
    value: { status: 409, error: "time-not-offered" },
  });
  const mine = await call("start_world", { key: "first" });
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

  const friend = await call("enter_world", { invitation: again.value.invitation });
  expect(friend).toMatchObject({ error: false, value: { as: "play", world: named } });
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
  const third = await call("enter_world", { invitation: again.value.invitation });
  expect(third).toMatchObject({ error: true, value: { error: "world-full" } });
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
    ["shared_leave", {}],
  ] as const)
    expect(await call(tool, { token: watching, ...args }), tool).toMatchObject({ error: true });
  const said = await post(
    "/v1/runtime/say",
    { version: 1, ...named, text: "May I?", requestId: "watch-1" },
    watching,
  );
  expect(said.ok).toBe(false);

  // Leaving gives up the place, and a player may come back.
  const left = await call("shared_leave", { token: friend.value.token });
  expect(left.value.outcome).toMatchObject({ status: "committed" });
  expect((await call("shared_look", { token })).value.people).toEqual([]);
  expect(await call("shared_join", { token: third.value.token })).toMatchObject({ error: false });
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
    reason: "That invitation is not to a world you can enter now.",
  });
}, 120_000);

it("withdraws one invitation and requires a new one after leaving an open world for good", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("town", true);
  const ok = async (tool: string, args: Record<string, unknown>) => {
    const { error, value, text } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const validUntil =
    "No time limit. It ends when replaced or withdrawn, when a player is removed, or when this world ends.";
  const host = await ok("play_start", { entry: "anyone" });
  expect(host.validUntil).toBe(validUntil);
  const leader = { token: host.token };
  const watch = await ok("play_invite", { ...leader, kind: "watch" });
  expect(watch.validUntil).toBe(validUntil);
  const friend = await ok("play_join", { invitation: host.invitation });
  const token = friend.token;
  expect((await call("play_invite", { token, withdraw: true })).value.error).toBe("not-yours");
  const withdrawn = await ok("play_invite", { ...leader, withdraw: true });
  expect(withdrawn).toMatchObject({ kind: "play", withdrawn: true });
  expect(withdrawn).not.toHaveProperty("invitation");
  expect((await call("play_join", { invitation: host.invitation })).value.error).toBe(
    "not-invited",
  );
  expect((await ok("play_join", { invitation: watch.invitation })).as).toBe("watch");
  const before = await ok("play_invite", leader);
  expect((await ok("play_leave", { token, permanent: true })).outcome.status).toBe("committed");
  for (const way of [
    {},
    { worldId: host.world.worldId },
    { invitation: before.invitation },
    { invitation: watch.invitation },
  ])
    expect((await call("play_join", { token, ...way })).error).toBe(true);
  expect((await ok("play_join", { invitation: before.invitation })).as).toBe("play");
  const after = await ok("play_invite", leader);
  const returned = await ok("play_join", { token, invitation: after.invitation });
  expect(returned.personaId).toBe(friend.personaId);
  expect(returned.token).not.toBe(token);
});
