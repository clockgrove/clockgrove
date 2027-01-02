// test-tier: 1
// test-seconds: 36
// test-claim: Only the town owner follows durable private starts, endings and idle periods, and each new start exports one town count.
// test-reason: Exercises MCP push and poll across real play, undo and more private births than an inspection page.
import { decodeBrowserScope, decodePrivacyCeiling } from "@clockgrove/contracts";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { analyticsEngineMetrics } from "../src/cloudflare-metrics.js";
import { privateWorldsPort } from "../src/private-worlds.js";
import { eventClient, guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("follows private play once across undo, resumed delivery and a full town", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "race",
          name: "Race",
          about: "Find the gallery.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            {
              id: "home",
              name: "Home",
              how: "Reach the gallery.",
              says: "Home again.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "win",
              world: "stops",
            },
            {
              id: "late",
              name: "Late",
              how: "Five minutes pass.",
              says: "Too late.",
              when: { is: "elapsed", ms: 300000 },
              result: "loss",
              world: "stops",
            },
          ],
        },
      ],
    },
  });
  const sql = truthOf(fixture as never);
  const town = decodeBrowserScope(world.scope);
  const connect = async (token: string) => {
    const { client, feed } = eventClient("town");
    onTestFinished(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
        authProvider: { token: async () => token },
      }),
    );
    return feed;
  };

  const feed = await connect(world.owner.credential);
  const subscribe = (
    name: string,
    cursor: string | null = null,
    delivery: "poll" | "push" = "poll",
    idleMs?: number,
  ) =>
    feed.subscribe({
      name: "private." + name,
      arguments: { ...town, ...(idleMs && { idleMs }) },
      delivery,
      cursor,
    });
  const save = async (name: string, idleMs?: number) => {
    const sub = await subscribe(name, null, "poll", idleMs);
    const point = sub.cursor;
    await sub.cancel();
    expect(point).toBeTruthy();
    return point;
  };
  const started = await save("started");
  const won = await save("won");
  const ended = await save("ended");
  await sql(
    "UPDATE clockgrove.world_memberships SET roles=ARRAY['world-member'] WHERE principal_id='principal-runtime'",
  );
  await expect(subscribe("started")).rejects.toMatchObject({
    kind: "forbidden",
  });
  await sql(
    "UPDATE clockgrove.world_memberships SET roles=ARRAY['world-member','owner'] WHERE principal_id='principal-runtime'",
  );
  await expect(subscribe("ended", won)).rejects.toMatchObject({ kind: "invalidParams" });
  const { token, world: scope } = (await call("play_start", { entry: "one" })).value;
  const { token: second, world: other } = (await call("play_start", { entry: "one" })).value;
  expect((await call("go", { token, exit: "north", key: "step" })).error).toBe(false);
  expect((await call("sleep", { token: second, minutes: 5, key: "nap" })).error).toBe(false);
  const time = async (id: string, column: string, from: string) =>
    new Date(
      await sql(`SELECT ${column} FROM clockgrove.${from} WHERE world_id='${id}'`),
    ).toISOString();
  const whenWon = await sql(
    `SELECT recorded_at FROM clockgrove.events WHERE world_id='${scope.worldId}' AND payload#>>'{fact,action}'='game-ended'`,
  );
  const whenEnded = await sql(
    `SELECT recorded_at FROM clockgrove.events WHERE world_id='${other.worldId}' AND payload#>>'{fact,action}'='game-ended'`,
  );
  const undo = await call("action", { token, kind: "undo" });
  expect(undo.value.outcome, undo.value.error).toMatchObject({
    status: "committed",
    undone: { acts: 1 },
  });
  const starts = await subscribe("started", started);
  const read = async (sub: typeof starts, data: unknown, timestamp: string) => {
    const { value } = await sub[Symbol.asyncIterator]().next();
    expect(value.data).toEqual(data);
    expect(value.timestamp).toBe(timestamp);
    return value.eventId;
  };
  for (const child of [scope, other])
    await read(starts, child, await time(child.worldId, "created_at", "worlds"));
  await starts.cancel();
  const push = await subscribe("won", won, "push");
  const winId = await read(push, scope, new Date(whenWon).toISOString());
  // Advancing the iterator acknowledges the event and releases its SDK checkpoint.
  const pending = push[Symbol.asyncIterator]().next();
  expect(push.cursor).not.toBe(won);
  const resume = push.cursor;
  await push.cancel();
  expect((await pending).done).toBe(true);
  const losses = await subscribe("ended", ended);
  await read(losses, other, new Date(whenEnded).toISOString());
  await losses.cancel();
  const post = poster(world.origin);
  const inspect = async () =>
    (await (
      await post(
        "/v1/runtime/private-worlds/inspect",
        { version: 1, ...town },
        world.owner.credential,
      )
    ).json()) as { worlds: { scope: typeof town; lastPlayedAtMs: number }[] };
  const before = await inspect();
  const quiet = before.worlds.toSorted((a, b) => a.lastPlayedAtMs - b.lastPlayedAtMs)[0]!;
  // Use a threshold longer than any pause while the guests were playing.
  const delay = Date.now() - Date.parse(await time(scope.worldId, "created_at", "worlds")) + 1000;
  const idle = await save("idle", delay);
  await expect(subscribe("idle", idle, "poll", delay + 1)).rejects.toMatchObject({
    kind: "invalidParams",
  });
  await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=110");
  const points: unknown[] = [];
  const port = privateWorldsPort(
    async (operation) => operation(fixture!.runtime),
    async () => {},
    async () => {},
    analyticsEngineMetrics({ writeDataPoint: (point) => points.push(point) }),
    async () => true,
  );
  const birth = (key: string) =>
    port.start(
      town,
      {
        tenantId: town.tenantId,
        principalId: world.owner.principalId,
        roles: ["world-member", "owner"],
        privacyCeiling: decodePrivacyCeiling({
          version: 1,
          allowedCategories: ["public_scene", "operator_evidence"],
        }),
      } as never,
      key,
      "one",
    );
  const worlds = [scope.worldId, other.worldId];
  for (let n = 0; n < 101; n++) {
    const fresh = await birth("new-" + n);
    if ("status" in fresh) throw new Error(fresh.status);
    worlds.push(fresh.worldId);
  }
  await birth("new-0");
  expect(points).toEqual(
    Array(101).fill({
      blobs: ["private_worlds_started", town.tenantId, town.worldId, "started"],
      doubles: [1, 0],
      indexes: [town.tenantId],
    }),
  );
  // The saved position predates a full SDK page. Inspect the whole sequence,
  // including the boundary and the repeated key.
  const backlog = await subscribe("started", started);
  const iterator = backlog[Symbol.asyncIterator]();
  for (const id of worlds) expect((await iterator.next()).value.data.worldId).toBe(id);
  await backlog.cancel();
  const quietSub = await subscribe("idle", idle, "poll", delay);
  await read(quietSub, quiet.scope, new Date(quiet.lastPlayedAtMs + delay).toISOString());
  await quietSub.cancel();
  expect((await call("go", { token, exit: "north", key: "again" })).error).toBe(false);
  const next = await subscribe("won", resume);
  const latest = await sql(
    `SELECT max(recorded_at) FROM clockgrove.events WHERE world_id='${scope.worldId}' AND payload#>>'{fact,action}'='game-ended'`,
  );
  expect(await read(next, scope, new Date(latest).toISOString())).not.toBe(winId);
  await next.cancel();
});
