// test-tier: 1
// test-seconds: 22
// test-claim: Living guests resume across pack versions, programs must be trusted and guest tokens stay local.
// test-reason: Exercises MCP, real guest admission and stored worlds through local Workers.
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { member } from "./account-tools.js";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds } from "./guest-shared-world.js";
import type { Body } from "./lighthouse-world.js";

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
        time: "play",
        modelsOff: true,
        behavior: {
          places: [
            { placeId: "below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
            { placeId: "above", spaces: ["beacon.tower"] },
          ],
        },
        packVersion,
        database: { fixture, mode: "provision" },
      });
    const first = await launch("8.0.0");
    const shared = await first.call("play_join");
    expect(shared.error).toBe(false);
    const mine = await first.call("play_start");
    expect(mine.error, mine.value.error).toBe(false);
    const { token, world, worldName, personaId } = mine.value;
    const started = await program(first.world.origin, first.world.owner.credential, "play_start", {
      guest: "Sam",
    });
    expect(started.personaId).toBeTruthy();
    expect(started.token.length).toBeLessThanOrEqual(60);
    const say = { token, action: { kind: "say", text: "I see the light." }, key: "before-deploy" };
    const said = await first.call("play_act", say);
    expect(said.value.outcome.status).toBe("committed");
    const account = await member(first.world.origin, first.world.player.credential);
    const [signed, { value: open }, { value: solo }] = await Promise.all([
      account("play_start"),
      first.call("play_start", { entry: "anyone" }),
      first.call("play_start", { entry: "one" }),
    ]);
    expect(signed.token.split(".").length).toBe(3);
    expect(signed.world?.tenantId, signed.error).toBe(world.tenantId);
    await first.close();
    const next = await launch("9.0.0");
    try {
      expect(next.world.scope.tenantId).not.toBe(first.world.scope.tenantId);
      expect(await guestScope(next.world.origin, shared.value.token)).toMatchObject({
        tenantId: next.world.scope.tenantId,
        worldId: next.world.scope.worldId,
      });
      expect((await next.call("play_act", say)).value.outcome).toEqual(said.value.outcome);
      const resumed = await program(next.world.origin, next.world.owner.credential, "play_join", {
        guest: "Sam",
        worldName: started.worldName,
      });
      expect(resumed.token.length).toBeLessThanOrEqual(60);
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

      const guest = async (tool: string, args: Body) => (await next.call(tool, args)).value;
      const player = await member(next.world.origin, next.world.player.credential);
      const returned = await player("play_join", { worldId: signed.world.worldId });
      expect(returned.token.split(".").length).toBe(3);
      expect(returned.world, returned.error).toEqual(signed.world);
      await Promise.all(
        (
          [
            [guest, back.value],
            [player, returned],
          ] as const
        ).map(async ([play, visitor]) => {
          const go = (exit: string) =>
            play("play_act", { token: visitor.token, action: { kind: "go", exit } });
          expect((await go("north")).outcome.status).toBe("committed");
          const up = await go("up");
          expect(up.outcome.crossing.spaceId).toBe("beacon.tower");
          const upstairs = await play("play_look", {
            token: up.token,
            ...(play === player && { plot: {} }),
          });
          expect(upstairs.look?.place.id, upstairs.error).toBe("beacon.tower");
          const undo = await play("play_undo", { token: up.token });
          expect(undo.outcome?.undone?.spaceId, undo.error).toBe("beacon.gallery");
          const downstairs = await play("play_look", { token: undo.token });
          expect(downstairs.look?.place.id, downstairs.error).toBe("beacon.gallery");
          expect(
            (
              await play("play_act", {
                token: undo.token,
                action: { kind: "say", text: "Back again." },
              })
            ).outcome.status,
          ).toBe("committed");
        }),
      );

      const sql = (query: string) => adminSql(fixture.environment, query);
      const current = next.world.scope.tenantId;
      const counts = () =>
        sql(`select
        (select count(*) from clockgrove.tenant_principals where tenant_id='${current}'),
        (select count(*) from clockgrove_management.guest_places where tenant_id='${current}'),
        (select count(*) from clockgrove.world_memberships where tenant_id='${current}')`);
      const before = await counts();
      const friend = await guest("play_join", { invitation: mine.value.invitation });
      expect(friend.world, friend.error).toEqual(world);
      const principal = async (visit: Body) => {
        const id = await sql(
          `select distinct principal_id from clockgrove.world_memberships where world_id='${visit.world.worldId}' and persona_id='${visit.personaId}'`,
        );
        expect(id).toMatch(/^guest:/);
        return id;
      };
      const friendId = await principal(friend);
      expect(
        await sql(
          `select distinct tenant_id from clockgrove.world_memberships where principal_id='${friendId}' and world_id='${first.world.scope.worldId}'`,
        ),
      ).toBe(world.tenantId);
      const once = await guest("play_invite", { token, singleUse: true });
      const joinOnce = () => guest("play_join", { invitation: once.invitation });
      expect((await joinOnce()).world.worldId).toBe(world.worldId);
      expect((await joinOnce()).why).toBe("used");
      const invited = await guest("play_invite", { token });
      await guest("play_invite", { token, withdraw: true });
      expect((await guest("play_join", { invitation: invited.invitation })).why).toBe("withdrawn");
      const last = await guest("play_invite", { token });
      await sql(
        `update clockgrove_birth.world_invitations set issued_at=clock_timestamp()-interval '24 hours' where world_id='${world.worldId}'`,
      );
      expect((await guest("play_join", { invitation: last.invitation })).why).toBe("lapsed");
      expect((await guest("play_join", { worldId: open.world.worldId })).world).toEqual(open.world);
      const returning = await guest("play_join", {
        token: friend.token,
        worldId: open.world.worldId,
      });
      expect(returning.world, returning.error).toEqual(open.world);
      expect(await principal(returning)).toBe(friendId);
      expect(await counts()).toBe(before);

      const fresh = await guest("play_start", { token });
      expect(fresh.world?.tenantId, fresh.error).toBe(current);
      expect(await principal(fresh)).toBe(await principal(mine.value));
      const entered = await guest("play_join", {
        token: friend.token,
        invitation: fresh.invitation,
      });
      expect(entered.world, entered.error).toEqual(fresh.world);
      expect(await principal(entered)).toBe(friendId);

      const change = async (operation: string, visitor: Body) => {
        const args = { operation, token: visitor.token, privateWorldId: visitor.world.worldId };
        const ask = await guest("play_start", args);
        expect(ask.status, ask.error).toBe("confirm");
        expect(ask.question).toBeTruthy();
        const confirm = () => guest("play_start", { ...args, confirmation: ask.confirmation });
        const result = await confirm();
        if (operation === "restart") {
          const replay = await confirm();
          expect(replay.world, replay.error).toEqual(result.world);
        }
        return result;
      };
      const restarted = await change("restart", solo);
      expect(restarted.world?.tenantId, restarted.error).toBe(world.tenantId);
      expect(restarted.world.worldId).not.toBe(solo.world.worldId);
      expect(
        await sql(
          `select pack_version from clockgrove_birth.pack_installations where world_id='${restarted.world.worldId}'`,
        ),
      ).toBe("8.0.0");
      expect((await change("give-up", open)).status).toBe("given-up");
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
      await fetch(`${second.world.origin}/v1/guests/guest`, { method: "POST", body: "{}" }),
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
