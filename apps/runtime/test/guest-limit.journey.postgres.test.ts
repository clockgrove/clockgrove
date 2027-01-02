// test-tier: 1
// test-seconds: 12
// test-claim: Twenty guests share an address, each with one budget across MCP and guest routes. Tokenless and invalid calls share the address budget.
// test-reason: Runs a local Worker with the guest issuer, rate limit bindings and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("serves twenty guests behind one address and charges each across both routes", async ({
  onTestFinished,
}) => {
  let now = Date.now();
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("crowd", true, undefined, {
    policy: { livingOnly: true, privateGuests: true },
    guestNow: () => now,
    requestsPerMinute: 2,
    // Room for joining and SDK discovery, but not the twenty looks as well.
    addressRequestsPerMinute: 24,
  });
  const route = async (token?: string) => {
    const response = await fetch(world.origin + "/v1/guests/guest", {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    await response.body?.cancel();
    return response.status;
  };
  const tool = async (name: string, token?: string) => {
    const response = await fetch(world.origin + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { token } },
      }),
    });
    await response.body?.cancel();
    return response.status;
  };
  const tokens: string[] = [];
  for (let i = 0; i < 20; i++) {
    const joined = await call("play_join");
    expect(joined.error).toBe(false);
    tokens.push(joined.value.token);
  }
  // Even across a minute boundary, 49 calls exceed two address windows.
  for (let i = 0; i < 49 && (await route()) !== 429; i++) {}
  const forged = "cgg_" + "a".repeat(32);
  for (const name of ["play_start", "play_join"]) expect(await tool(name)).toBe(429);
  expect(await route(forged)).toBe(429);
  expect(await tool("play_look", forged)).toBe(429);
  for (const token of tokens) {
    expect((await call("play_look", { token })).error).toBe(false);
    expect(await route(token)).toBe(200);
    expect(await tool("play_look", token)).toBe(429);
  }
  now += 366 * 86_400_000;
  // A newly available player bucket cannot rescue an expired token.
  expect(await route(tokens[0])).toBe(429);
  expect(await tool("play_look", tokens[0])).toBe(429);
});
