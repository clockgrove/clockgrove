// test-tier: 0
// test-seconds: 17
// test-claim: A guest asks for a pass through one MCP client and presents its words once through another,
//  to a private game and to the shared space: both read the same account, the first token works
//  until the guest asks to end it, and a used, an expired and an unknown pass are refused alike.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { decodeJwt } from "jose";
import { expect, it } from "vitest";
import { PrivateGameClient, visitorRequest } from "../../../packages/client/src/index.js";
import { eventClient, guestScope, guestWorlds, moveNorth, poster } from "./guest-shared-world.js";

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
    // Rain wets the oak chair on the move and soaks it on the wait, so both acts count.
    facts: [
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.hall", fact: "sky", value: "rain" },
    ],
    privateGameNow: () => Date.now() + skew,
  });
  const { client } = eventClient("another app");
  await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  onTestFinished(() => client.close());
  const other = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args });
    return JSON.parse((content as { text: string }[])[0]!.text);
  };

  // A private game, begun through the first app.
  const start = (await call("start_game", { name: "Ada" })).value;
  const { gameId } = start;
  const first = { gameId, token: start.token };
  const asked = Date.now();
  const { pass, expiresAt } = (await call("make_pass", first)).value;
  expect(pass).toMatch(WORDS);
  expect(Date.parse(expiresAt) - asked).toBeGreaterThanOrEqual(TEN_MINUTES);
  expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(TEN_MINUTES);
  // Nobody else gets one to this game.
  const stranger = (await call("start_game")).value;
  expect((await call("make_pass", { ...first, token: stranger.token })).value).toMatchObject({
    status: 404,
    error: "unknown-game",
  });

  // The words as a person might type them, answered as joining or starting is.
  const carried = await other("use_pass", { pass: ` ${pass.toUpperCase().replaceAll(" ", "-")}.` });
  expect(Object.keys(carried)).toEqual(Object.keys(start));
  expect(carried).toEqual({ ...start, token: carried.token });
  expect(carried.token).not.toBe(start.token);
  expect(decodeJwt(carried.token).sub).toBe(decodeJwt(start.token).sub);
  const second = { gameId, token: carried.token };

  // Each app acts, and the account reads the same from both.
  expect((await other("act", { ...second, action: moveNorth })).refusal).toBeUndefined();
  expect((await call("act", { ...first, action: { kind: "wait" } })).value.refusal).toBeUndefined();
  for (const read of ["look", "recap"]) {
    const here = (await call(read, first)).value;
    expect(await other(read, second)).toEqual(here);
    // The start, the second app's move and the first one's wait.
    if (read === "recap") expect(here.answers).toHaveLength(3);
  }

  // Used, unknown and expired passes, and one a newer pass replaced, are refused alike.
  const replaced = (await call("make_pass", first)).value.pass;
  const lapsing = (await call("make_pass", first)).value.pass;
  for (const words of [pass, "abandon ability able about above", replaced])
    expect(await other("use_pass", { pass: words })).toEqual(refused);
  skew = TEN_MINUTES;
  expect(await other("use_pass", { pass: lapsing })).toEqual(refused);

  // The first app's token ends only when the guest asks, and only that one. Two apps at once with
  // the same words: one gets in.
  const games = new PrivateGameClient(world.origin);
  const last = await games.pass(gameId, start.token);
  const both = await Promise.allSettled([
    games.carryOn(last.pass, { endOld: true }),
    games.carryOn(last.pass, { endOld: true }),
  ]);
  expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((await call("look", first)).value).toEqual({
    ok: false,
    status: 401,
    error: "invalid-token",
  });
  expect((await other("look", second)).answer.gameId).toBe(gameId);

  // The shared space: the same persona in the same place, heard as one person.
  const ada = (await call("shared_join")).value;
  const scope = await guestScope(world.origin, ada.token);
  const post = poster(world.origin);
  // An act on the runtime's own route, which remembers who is asking.
  const say = async () => {
    const seen = await post("/v1/runtime/visitors/context", { version: 1, ...scope }, ada.token);
    if (seen.ok) known = (await seen.json()) as Record<string, string>;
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
  expect(there.token).not.toBe(ada.token);
  expect(there.look).toEqual(ada.look);
  // The runtime acted for the ended token a moment ago, and refuses it now.
  expect(await say()).toBe(401);

  // The client SDK presents the shared space's pass too, whichever client asked for it.
  const spoken = (await call("make_pass", { token: there.token })).value.pass;
  const onward = await games.carryOn(spoken, { endOld: true });
  const { narrator } = start.answer;
  expect(onward).toEqual({ token: expect.any(String), scope, narrator });
  expect(decodeJwt(onward.token).sub).toBe(decodeJwt(ada.token).sub);
  expect(await guestScope(world.origin, there.token)).toBeUndefined();
  const again = await games.carryOn((await games.pass(undefined, onward.token)).pass);
  expect(await guestScope(world.origin, again.token)).toEqual(scope);
});
