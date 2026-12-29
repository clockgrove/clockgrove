// test-tier: 1
// test-seconds: 48
// test-claim: Private hands and other draws vary across starts unless fixed, and a win replays after restart.
// test-reason: Play through the Worker and replay PostgreSQL journals across a server restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  birthRandomState,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  replayBirth,
  replayPartition,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import {
  drawNamedRandomStream,
  restoreNamedRandomState,
  shuffleNamedRandomStream,
} from "@clockgrove/kernel";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import {
  bundleLocalWorker,
  type LocalDatabaseFixture,
  type LocalWorldReady,
} from "../local/world.js";
import { type Call, serving } from "./wickerfold-world.js";
import { truthOf, withClient } from "./world-fixture.js";

const ids = Array.from({ length: 32 }, (_, i) => "card-" + i);
const ending = [{ ending: "lifted", players: [{ result: "win" }] }];

async function play(call: Call, key: string, guest?: string) {
  const ask = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    expect(result.error, name + " " + result.value.error).toBe(false);
    return result.value;
  };
  guest ??= (await call("start_world", { key })).value.token;
  const { token, world } = await ask("start_world", { key, ...(guest && { token: guest }) });
  const act = async (action: object) =>
    expect((await ask("play_act", { token, action })).outcome.status).toBe("committed");
  await act({ kind: "game-start", game: "lift" });
  const cards = (await ask("shared_look", { token })).holding.pieces.map(
    ({ id }: { id: string }) => id,
  );
  await act({ kind: "carry", act: "pickup", thingId: "beacon.hammer" });
  expect((await ask("play_games", { token })).ended).toMatchObject(ending);
  return { token, world, cards };
}

async function replay(
  fixture: LocalDatabaseFixture,
  town: LocalWorldReady,
  { world, cards }: Awaited<ReturnType<typeof play>>,
) {
  const authorization = {
    tenantId: decodeOpaqueId(town.scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(town.owner.principalId, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: [...PRIVACY_CATEGORIES],
    }),
  };
  const [partition, head, hash] = (
    await truthOf(fixture)(
      `SELECT p.partition_id || ' ' || p.head_sequence || ' ' || s.state_hash FROM clockgrove.timeline_partitions p JOIN clockgrove.partition_states s USING(tenant_id,world_id,timeline_id,partition_id) WHERE p.world_id='${world.worldId}'`,
    )
  ).split(" ");
  const scope = {
    tenantId: authorization.tenantId,
    worldId: decodeOpaqueId(world.worldId, "WorldId"),
    timelineId: decodeOpaqueId(world.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(partition!, "PartitionId"),
  };
  return withClient(fixture.environment, async (client) => {
    const ports = {
      birth: new PostgreSqlWorldProvisioningStore(client),
      events: new JournalRangeReader(
        new PostgreSqlJournalRangeSource(client, authorization),
        JOURNAL_EVENT_REGISTRY,
      ),
      decodeResource,
    };
    const initial = await replayBirth(authorization, scope, ports);
    const result = await replayPartition(scope, initial, BigInt(head!), ports);
    expect(result.stateHash).toBe(hash);
    const { birth } = await ports.birth.readBirth({
      authorization,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
    });
    let streams = restoreNamedRandomState(birthRandomState(birth));
    expect(shuffleNamedRandomStream(streams, "weather", ids).order.slice(0, 12)).toEqual(cards);
    const rolls = Array.from({ length: 20 }, () => {
      const { randomState, draw } = drawNamedRandomStream(streams, "dice");
      streams = randomState;
      return 1 + Number(BigInt.asUintN(32, draw.rawValue) % 6n);
    });
    return { cards, rolls, hash, streams: birth.randomStreams };
  });
}

it.each(["fresh", "fixed"])("plays %s private hands and replays a recorded win", async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), "chance-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const pack = join(dir, "pack");
  const source = await buildVisitorWorldSource();
  source.manifest.randomStreams.push({ ...source.manifest.randomStreams[0], name: "dice" });
  await writePack(
    pack,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      sharedGuests: true,
      ...(mode === "fixed" && { fixedPrivateSeed: true }),
      holdings: [
        {
          id: "hand",
          game: "lift",
          stream: "weather",
          pieces: ids.map((id) => ({ id, name: id })),
          deal: 12,
          outside: "count",
        },
      ],
      games: [
        {
          id: "lift",
          name: "Lift",
          about: "Lift the hammer.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          endings: [
            {
              id: "lifted",
              name: "Lifted",
              how: "Take the hammer.",
              says: "Up!",
              when: { is: "player-holds", thing: "beacon.hammer" },
              result: "win",
            },
          ],
        },
      ],
    })),
  );
  const script = bundleLocalWorker(dir);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, script, pack, join(dir, "games"));
    const before = await serve("provision", async (town, call) => {
      const first = await play(call, "first");
      const second = await play(call, "second", first.token);
      return {
        first,
        one: await replay(fixture, town, first),
        two: await replay(fixture, town, second),
      };
    });
    if (mode === "fixed") {
      expect(before.two.cards).toEqual(before.one.cards);
      expect(before.two.rolls).toEqual(before.one.rolls);
      for (const stream of before.one.streams)
        expect(stream.stateWords).toEqual(["-1", "5", "-6", "7"]);
      return;
    }
    for (const stream of before.one.streams)
      expect(stream.stateWords).not.toEqual(["-1", "5", "-6", "7"]);
    await serve("resume", async (town, call) => {
      expect((await call("play_games", { token: before.first.token })).value.ended).toMatchObject(
        ending,
      );
      expect(await replay(fixture, town, before.first)).toEqual(before.one);
      const sql = truthOf(fixture);
      const townRow = `FROM clockgrove.worlds WHERE world_id='${town.scope.worldId}'`;
      expect(await sql(`SELECT private_deal_cursor IS NULL ${townRow}`)).toBe("t");
      // Simulate a town with an existing cursor whose next hand is already known.
      const known = birthRandomState({ randomStreams: before.one.streams });
      await sql(
        `UPDATE clockgrove.worlds SET private_deal_cursor='${known}' WHERE world_id='${town.scope.worldId}'`,
      );
      const three = await replay(fixture, town, await play(call, "first"));
      expect(await sql(`SELECT private_deal_cursor ${townRow}`)).toBe(known);
      for (const field of ["cards", "rolls"] as const) {
        expect(
          new Set([before.one, before.two, three].map((run) => JSON.stringify(run[field]))).size,
        ).toBe(3);
      }
    });
  });
});
