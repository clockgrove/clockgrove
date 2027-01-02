// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17
// test-claim: A guest asks for a pass through one MCP client and presents its words once through another,
//  to a private world and to the shared space: both read the same account, the first token works
//  until the guest asks to end it, and a used, an expired and an unknown pass are refused alike.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { LivingWorldClient, visitorRequest } from "../../../packages/client/src/index.js";
import { eventClient, guestScope, guestWorlds, poster } from "./guest-shared-world.js";

const WORDS = /^[a-z]+( [a-z]+){4}$/u;
const TEN_MINUTES = 10 * 60_000;
const refused = {
  ok: false,
  status: 403,
  error: "pass-refused",
  reason: "This pass can't be used.",
};

it("carries a guest into another app as the same player", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  let skew = 0;
  const launch = await guestWorlds(onTestFinished);
  const { call, world } = await launch("open", true, undefined, {
    guestNow: () => Date.now() + skew,
  });
  const { client } = eventClient("another app");
  await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  onTestFinished(() => client.close());
  const other = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args });
    return JSON.parse((content as { text: string }[])[0]!.text);
  };

  const start = (await call("play_start", { name: "Ada" })).value;
  async function inspect(token: string, status = 200) {
    const response = await fetch(`${world.origin}/v1/guests/guest`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(status);
    return (await response.json()) as { subject: string; issuedAt: number; expiresAt: number };
  }
  const identity = await inspect(start.token);
  expect(identity.subject).toBeTruthy();
  expect(identity.expiresAt - identity.issuedAt).toBe(365 * 86_400_000);
  await inspect("cgg_" + "a".repeat(32), 401);
  await inspect(start.token.slice(0, -1) + (start.token.endsWith("A") ? "B" : "A"), 401);
  const first = { token: start.token };
  const asked = Date.now();
  const { pass, expiresAt } = (await call("make_pass", first)).value;
  expect(pass).toMatch(WORDS);
  expect(Date.parse(expiresAt) - asked).toBeGreaterThanOrEqual(TEN_MINUTES);
  expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(TEN_MINUTES);
  // The words as a person might type them, answered as joining or starting is.
  const carried = await other("use_pass", { pass: ` ${pass.toUpperCase().replaceAll(" ", "-")}.` });
  expect(carried.personaId).toBe(start.personaId);
  expect(carried.token !== start.token).toBe(true);
  expect(carried.token.length).toBeLessThanOrEqual(60);
  expect((await inspect(carried.token)).subject).toBe(identity.subject);
  const second = { token: carried.token };
  expect(await guestScope(world.origin, carried.token)).toEqual(
    await guestScope(world.origin, start.token),
  );
  for (const player of [first, second]) {
    expect((await other("play_act", { ...player, action: { kind: "wait" } })).outcome.status).toBe(
      "waited",
    );
  }
  expect((await other("play_look", second)).look).toEqual(
    (await call("play_look", first)).value.look,
  );

  // Used, unknown and expired passes, and one a newer pass replaced, are refused alike.
  const replaced = (await call("make_pass", first)).value.pass;
  const lapsing = (await call("make_pass", first)).value.pass;
  for (const words of [pass, "abandon ability able about above", replaced])
    expect(await other("use_pass", { pass: words })).toEqual(refused);
  skew = TEN_MINUTES;
  expect(await other("use_pass", { pass: lapsing })).toEqual(refused);

  // The first app's token ends only when the guest asks, and only that one. Two apps at once with
  // the same words: one gets in.
  const games = new LivingWorldClient(client);
  const last = await games.pass(start.token);
  if (!last.ok) throw new Error(last.code);
  const both = await Promise.all([
    games.carryOn(last.value.pass, true),
    games.carryOn(last.value.pass, true),
  ]);
  expect(both.map(({ ok }) => ok).sort()).toEqual([false, true]);
  expect(await guestScope(world.origin, start.token)).toBeUndefined();
  expect((await other("play_look", second)).look).toBeDefined();

  // The shared space: the same persona in the same place, heard as one person.
  const ada = (await call("play_join")).value;
  expect(ada.token.length).toBeLessThanOrEqual(60);
  const sharedIdentity = await inspect(ada.token);
  expect(sharedIdentity.subject).not.toBe(identity.subject);
  const scope = await guestScope(world.origin, ada.token);
  const post = poster(world.origin);
  // An act on the runtime's own route, which remembers who is asking.
  const say = async () => {
    const seen = await post(
      "/v1/runtime/visitors/state",
      { remember: false, version: 1, ...scope },
      ada.token,
    );
    if (seen.ok) known = ((await seen.json()) as { command: Record<string, string> }).command;
    const action = { kind: "say", text: "Hello." } as const;
    const { body } = visitorRequest(scope as never, known as never, action);
    return (await post("/v1/runtime/commands", body, ada.token)).status;
  };
  let known: Record<string, string> = {};
  expect(await say()).toBe(200);
  const shared = (await call("make_pass", { token: ada.token })).value;
  const there = await other("use_pass", { pass: shared.pass, endOld: true });
  expect(Object.keys(there)).toEqual(Object.keys(ada));
  expect(there.personaId).toBe(ada.personaId);
  expect(there.token !== ada.token).toBe(true);
  expect(there.look).toEqual(ada.look);
  // The runtime acted for the ended token a moment ago, and refuses it now.
  expect(await say()).toBe(401);

  // The client SDK presents the shared space's pass too, whichever client asked for it.
  const spoken = (await call("make_pass", { token: there.token })).value.pass;
  const onward = await games.carryOn(spoken, true);
  if (!onward.ok) throw new Error(onward.code);
  expect((await inspect(onward.value.token)).subject).toBe(sharedIdentity.subject);
  expect(await guestScope(world.origin, there.token)).toBeUndefined();
  const fresh = await games.pass(onward.value.token);
  if (!fresh.ok) throw new Error(fresh.code);
  const again = await games.carryOn(fresh.value.pass);
  if (!again.ok) throw new Error(again.code);
  expect(await guestScope(world.origin, again.value.token)).toEqual(scope);
  skew += 365 * 86_400_000;
  await inspect(again.value.token, 401);
});
