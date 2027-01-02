// test-tier: 1
// test-seconds: 25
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
  const spare = await fetch(world.origin + "/v1/guests/guest", { method: "POST", body: "{}" });
  expect(spare.status).toBe(201);
  const { token: expiring } = (await spare.json()) as { token: string };
  const minute = () => Math.floor(Date.now() / 60_000);
  const fillAddress = async () => {
    // Even across a minute boundary, 49 calls exceed two address windows.
    for (let i = 0; i < 49; i++) if ((await route()) === 429) return;
    throw new Error("The address limit did not apply");
  };
  await fillAddress();
  const over: number[] = [];
  for (const token of tokens) {
    expect((await call("play_look", { token })).error).toBe(false);
    expect(await route(token)).toBe(200);
    over.push(await tool("play_look", token));
  }
  // At most one guest can straddle the binding's minute boundary.
  expect(over.filter((status) => status === 429).length).toBeGreaterThanOrEqual(19);
  now += 366 * 86_400_000;
  const forged = "cgg_" + "a".repeat(32);
  // Check the whole fallback group in one window. The spare has never spent a player unit.
  for (let attempt = 0; attempt < 2; attempt++) {
    await fillAddress();
    const startMinute = minute();
    const statuses = [
      await tool("play_start"),
      await tool("play_join"),
      await route(forged),
      await tool("play_look", forged),
      await route(expiring),
      await tool("play_look", expiring),
    ];
    if (attempt === 0 && minute() !== startMinute) continue;
    expect(statuses).toEqual([429, 429, 429, 429, 429, 429]);
    break;
  }
});
