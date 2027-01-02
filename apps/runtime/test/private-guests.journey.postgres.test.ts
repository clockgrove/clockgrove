// test-tier: 1
// test-seconds: 20
// test-claim: Living private guests can invite, resume on the page and change apps without entering town.
// test-reason: Policy, guest tokens, passes and admission cross MCP, the Worker and PostgreSQL.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { openPlayView } from "../../../templates/play-view/index.js";
import { eventClient, guestScope, guestWorlds, poster } from "./guest-shared-world.js";

const closed = { error: true, value: { error: "guests-not-shared" } };

it("keeps private play, invitations, passes and page reloads outside town", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, client } = await start("private", true, undefined, {
    policy: {
      sharedGuests: false,
      privateGuests: true,
      livingOnly: true,
      title: "The Lantern",
      opening: "Talk to the keeper about the lamp.",
      description: "Keep the light burning.",
    },
  });
  expect(client.getServerVersion()).toMatchObject({
    title: "The Lantern",
    description: "Keep the light burning.",
  });
  expect(await call("play_join")).toMatchObject(closed);
  const mine = await call("play_start");
  expect(mine.error, mine.value.error).toBe(false);
  const { token, world: scope, personaId } = mine.value;
  expect(scope.worldId).not.toBe(world.scope.worldId);
  expect(mine.value.howTo).toMatch(/^Talk to the keeper about the lamp\./u);
  expect(mine.value.title).toBe("The Lantern");
  const { worldName } = mine.value;
  expect(worldName.split(" ")).toHaveLength(3);
  expect(await call("play_worlds", { token })).toMatchObject({
    error: false,
    value: { private: true, worlds: [{ name: worldName, worldId: scope.worldId }] },
  });
  expect(await call("play_join", { token, worldName })).toMatchObject({
    error: false,
    value: { world: scope, personaId, title: "The Lantern", worldName },
  });
  const invite = await call("play_invite", { token });
  expect(invite.error).toBe(false);
  expect(await call("play_join", { worldId: scope.worldId })).toMatchObject({
    error: true,
    value: { error: "not-invited" },
  });
  const friend = await call("play_join", { invitation: invite.value.invitation });
  expect(friend).toMatchObject({ error: false, value: { world: scope, as: "play" } });
  expect(friend.value.personaId).not.toBe(personaId);
  const pass = await call("make_pass", { token });
  expect(pass.error).toBe(false);
  const { client: other } = eventClient("second app");
  await other.connect(new StreamableHTTPClientTransport(new URL("/mcp", world.origin)));
  onTestFinished(() => other.close());
  async function carry(words: string, endOld = false) {
    const next = await other.callTool({ name: "use_pass", arguments: { pass: words, endOld } });
    const answer = next.content[0];
    if (next.isError || answer?.type !== "text") throw new Error("pass refused");
    return JSON.parse(answer.text);
  }
  const resumed = await carry(pass.value.pass);
  expect(resumed.personaId).toBe(personaId);
  expect(await guestScope(world.origin, resumed.token)).toEqual(scope);
  const watch = await call("play_invite", { token, kind: "watch" });
  const watcher = await call("play_join", { invitation: watch.value.invitation });
  expect(watcher).toMatchObject({ error: false, value: { as: "watch" } });
  const original = watcher.value.token;
  const watchingPass = await call("make_pass", { token: original });
  expect(watchingPass.error).toBe(false);
  const action = { kind: "say", text: "Welcome to the garden." };
  expect((await call("play_act", { token, action })).error).toBe(false);
  const watching = await carry(watchingPass.value.pass, true);
  expect(watching).toMatchObject({
    as: "watch",
    look: { watching: true },
    speech: [{ text: action.text }],
  });
  expect(await guestScope(world.origin, watching.token)).toEqual(scope);
  expect((await call("play_look", { token: original })).error).toBe(true);
  expect((await call("play_act", { token: watching.token, action })).error).toBe(true);
  const town = await poster(world.origin)("/v1/guests/guest", { world: world.scope }, token);
  const back = (await town.json()) as { token: string };
  expect(await call("play_join", { token: back.token })).toMatchObject(closed);
  expect((await call("play_look", { token: back.token })).error).toBe(true);
  expect(await call("make_pass", { token: back.token })).toMatchObject(closed);
  onTestFinished(() => sessionStorage.removeItem("clockgrove.play.guest"));
  const page = () =>
    openPlayView(client, (result) => {
      const block = result.content[0];
      if (result.isError || block?.type !== "text") throw new Error("page entry failed");
      return JSON.parse(block.text);
    });
  const first = await page();
  expect((await guestScope(world.origin, first.token)).worldId).not.toBe(world.scope.worldId);
  expect((await page()).personaId).toBe(first.personaId);
});

it("defaults to closed, preserves open towns and allows town alone", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const none = await start("none", false);
  for (const tool of ["play_start", "play_join"])
    expect(await none.call(tool)).toMatchObject(closed);
  const both = await start("both", true);
  expect((await both.call("play_join")).error).toBe(false);
  const mine = await both.call("play_start");
  expect(mine.error).toBe(false);
  const pass = await both.call("make_pass", { token: mine.value.token });
  const back = await both.call("use_pass", { pass: pass.value.pass });
  expect(back).toMatchObject({ error: false, value: { personaId: mine.value.personaId } });
  expect(await guestScope(both.world.origin, back.value.token)).toEqual(mine.value.world);
  const town = await start("town", true, undefined, { policy: { privateGuests: false } });
  expect((await town.call("play_join")).error).toBe(false);
  expect(await town.call("play_start")).toMatchObject(closed);
});
