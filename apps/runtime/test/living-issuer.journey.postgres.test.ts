// test-tier: 1
// test-seconds: 22
// test-claim: Living guests resume across pack versions, programs must be trusted and guest tokens stay local.
// test-reason: Exercises MCP, real guest admission and stored worlds through local Workers.
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { guestWorlds } from "./guest-shared-world.js";

const policy = { livingOnly: true, privateGuests: true };
async function program(
  origin: string,
  credential: string,
  name: string,
  args: Record<string, unknown>,
) {
  const response = await fetch(origin + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "Clockgrove-Program": credential,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer = (await response.json()) as { result: { content: [{ text: string }] } };
  return JSON.parse(answer.result.content[0].text);
}
it("claim 3 finds and reopens a player's world after a pack version change", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const launch = (packVersion: string) =>
      start("home", true, undefined, {
        policy,
        packVersion,
        database: { fixture, mode: "provision" },
      });
    const first = await launch("8.0.0");
    const mine = await first.call("play_start");
    expect(mine.error, mine.value.error).toBe(false);
    const { token, world, worldName, personaId } = mine.value;
    const started = await program(first.world.origin, first.world.owner.credential, "play_start", {
      guest: "Sam",
    });
    expect(started.personaId).toBeTruthy();
    const say = { token, action: { kind: "say", text: "I see the light." }, key: "before-deploy" };
    const said = await first.call("play_act", say);
    expect(said.value.outcome.status).toBe("committed");
    await first.close();
    const next = await launch("9.0.0");
    try {
      expect(next.world.scope.tenantId).not.toBe(first.world.scope.tenantId);
      expect((await next.call("play_act", say)).value.outcome).toEqual(said.value.outcome);
      const resumed = await program(next.world.origin, next.world.owner.credential, "play_join", {
        guest: "Sam",
        worldName: started.worldName,
      });
      expect(resumed.personaId).toBe(started.personaId);
      expect(resumed.world).toEqual(started.world);
      expect((await next.call("play_look", { token })).error).toBe(false);
      const found = await next.call("play_worlds", { token });
      expect(found.error, found.value.error).toBe(false);
      expect(found.value.worlds).toContainEqual(
        expect.objectContaining({ name: worldName, worldId: world.worldId }),
      );
      const back = await next.call("play_join", { token, worldName });
      expect(back.error, back.value.error).toBe(false);
      expect(back.value.world).toEqual(world);
      expect(back.value.personaId).toBe(personaId);
    } finally {
      await next.close();
    }
  });
});
it("claim 4 refuses untrusted programs with and without a guest name", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { world } = await start("program", true, undefined, { policy });
  for (const name of ["play_join", "play_start", "play_worlds"]) {
    for (const args of [{}, { guest: "Ada" }])
      expect(await program(world.origin, "untrusted", name, args)).toMatchObject({
        status: 401,
        error: "untrusted-host",
      });
  }
  const mine = await program(world.origin, world.owner.credential, "play_start", { guest: "Ada" });
  expect(mine.worldName).toBeTruthy();
  expect(
    await program(world.origin, "untrusted", "play_look", { token: mine.token }),
  ).toMatchObject({ status: 401, error: "untrusted-host" });
  const back = await program(world.origin, world.owner.credential, "play_join", {
    guest: "Ada",
    worldName: mine.worldName,
  });
  expect(back.personaId).toEqual(mine.personaId);
  const other = await program(world.origin, world.player.credential, "play_join", {
    guest: "Ada",
    worldName: mine.worldName,
  });
  expect(other.personaId).toBeUndefined();
});
it("claim 5 refuses a guest of another installation, and an address past its budget", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const first = await start("a", true, undefined, { policy });
  const second = await start("b", true, undefined, { policy, requestsPerMinute: 2 });
  const visitor = await first.call("play_join");
  expect(visitor.error).toBe(false);
  const { token } = visitor.value;
  expect((await first.call("play_look", { token })).error).toBe(false);
  const refused = await second.call("play_join", { token });
  expect(refused.error).toBe(true);
  expect(refused.value.error).toBe("invalid-token");
  // Five calls span at most two minutes of two requests each.
  const answers = [];
  for (let sent = 0; sent < 5; sent++)
    answers.push(
      await fetch(`${second.world.origin}/v1/private-games/guest`, { method: "POST", body: "{}" }),
    );
  const over = answers.find(({ status }) => status !== 201);
  expect([over?.status, over?.headers.get("retry-after"), await over?.json()]).toEqual([
    429,
    "60",
    { error: "rate_limited" },
  ]);
  const listed = await fetch(`${second.world.origin}/mcp`, { method: "POST", body: "{}" });
  expect(listed.status).toBe(429);
});

it("admits a new program guest by open world ID", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("open", true, undefined, { policy });
  const host = await call("play_start", { entry: "anyone" });
  expect(host.error).toBe(false);
  const worldId = host.value.world.worldId;
  const joined = await program(world.origin, world.owner.credential, "play_join", {
    guest: "Rae",
    worldId,
  });
  expect(joined).toMatchObject({ as: "play", world: { worldId }, personaId: expect.any(String) });
  expect(joined.personaId).not.toBe(host.value.personaId);
});
