// test-tier: 1
// test-seconds: 35
// test-claim: Typed waits save each minute of an hour and a day within the play call trip budgets and wake at nightfall. A late memory never costs a repeated batch. Observers remember each source once even after an interrupted or stalled pass.
// test-reason: The trip count and replay require the guest Worker and the PostgreSQL journal.
import { join } from "node:path";
import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import {
  decodeCanonicalNode,
  decodeOpaqueId,
  decodePrivacyCeiling,
  PRIVACY_CATEGORIES,
} from "@clockgrove/contracts";
import { DEFAULT_RELATIONSHIP_POLICY_RESOURCE } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { bundleLocalWorker } from "../local/world.js";
import { hammer as lamp } from "./living-play.js";
import { startWait } from "./played-wait-world.js";
import { truthOf } from "./world-fixture.js";

async function covered(sql: ReturnType<typeof truthOf>, worldId: string) {
  const where = "where world_id='" + worldId + "'";
  // Perception is post-commit. Allow the existing 30 s hint deadline.
  await expect
    .poll(
      () =>
        sql(`select covered_sequence=(select max(partition_sequence) from clockgrove.events ${where})
    from clockgrove.perception_cursors ${where}`),
      { timeout: 30000 },
    )
    .toBe("t");
}

// Compare the keeper's ordered stream with the original per-command observations.
// A dangling citation, a changed cause or a different observer must also fail.
async function remembered(sql: ReturnType<typeof truthOf>, worldId: string, day = false) {
  const where = "where world_id='" + worldId + "'";
  await covered(sql, worldId);
  const rows = JSON.parse(
    await sql(`with memories as (
    select *,lag(event_id) over (partition by actor_id order by actor_sequence) prior
      from clockgrove.cognitive_events ${where} and simulation_time>100000)
    select json_agg(json_build_array(m.event_type,m.simulation_time,
      case when m.actor_id='beacon.master' and m.command_id=e.command_id
        and m.simulation_time=e.simulation_time and m.payload->>'sourceEventType'=e.event_type
        and (m.event_type='PerceptionRecorded' or m.payload->'perceptionIds'->>0=m.prior)
      then e.partition_sequence
      when m.event_type='BeliefRevised' and m.payload->>'episodeId'=m.prior then 0 end)
      order by m.actor_sequence)
    from memories m left join clockgrove.events e on e.tenant_id=m.tenant_id
      and e.event_id=m.payload->>'sourceEventId'`),
  );
  const consumed = (time: number, position: number) => [
    ["PerceptionRecorded", time, position],
    ["EpisodeRecorded", time, position],
    ["BeliefRevised", time, 0],
  ];
  expect(rows).toEqual([
    ["PerceptionRecorded", 100206, 11],
    ["PerceptionRecorded", 100206, 14],
    ...consumed(100206, 15),
    ...(day ? [...consumed(86400000, 4370), ...consumed(86400000, 4374)] : []),
  ]);
}

it("recovers an interrupted minute once with its original causes", async (ctx) => {
  const { call, fixture } = await startWait(ctx);
  const { token, world } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  // The sequence survives rollback of the earlier perceptions and the cursor.
  await sql(`create sequence interruption;
    create function interrupt_memory() returns trigger language plpgsql security definer as $$
    begin
      if nextval('public.interruption')=1 then raise exception 'interrupted perception'; end if;
      return new;
    end $$;
    create trigger interrupt_memory before insert on clockgrove.cognitive_events for each row
    when (new.event_type='EpisodeRecorded' and new.simulation_time=100206)
    execute function interrupt_memory();`);
  for (const minutes of [3, 2]) {
    const { value } = await call("play_act", { token, action: { kind: "sleep", minutes } });
    expect(value.outcome.status).toBe("committed");
    expect(value.perceived).toEqual(
      minutes === 3 ? ["Keeper moves about.", "Keeper stops.", "Keeper uses some of Cistern."] : [],
    );
  }
  await remembered(sql, world.worldId);
  expect(await sql("select last_value from interruption")).toBe("2");
});

it("finishes a final range after recovery covered its first command", async (ctx) => {
  const { call, fixture } = await startWait(ctx);
  const { token, world } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  await call("play_act", { token, action: { kind: "sleep", minutes: 5 } });
  await remembered(sql, world.worldId);
  // Reproduce a recovery page winning the cursor through the first quiet
  // command. The final range has no later notification to rescue its tail.
  await sql(`create sequence partial_page;
    create function cover_first() returns trigger language plpgsql security definer as $$
    begin
      if nextval('public.partial_page')=1 then
        update clockgrove.perception_cursors set covered_sequence=(
          select max(partition_sequence) from clockgrove.events where command_id=(
            select command_id from clockgrove.events where partition_sequence=old.covered_sequence+1))
          where partition_id=old.partition_id;
        return null;
      end if;
      return new;
    end $$;
    create trigger cover_first before update on clockgrove.perception_cursors for each row
    when (pg_trigger_depth()=0 and new.covered_sequence>old.covered_sequence+3)
    execute function cover_first();`);
  await call("play_act", { token, action: { kind: "sleep", minutes: 10 } });
  await remembered(sql, world.worldId);
  expect(await sql("select is_called from partial_page")).toBe("t");
});

it("saves each minute within the wait trip budgets", { timeout: 90000 }, async (ctx) => {
  const log: string[] = [];
  const { call, fixture, world, trips } = await startWait(ctx, undefined, undefined, {
    build: (work) => bundleLocalWorker(work, join(import.meta.dirname, "played-memory.worker.ts")),
    log(line) {
      if (line.startsWith("memory ")) log.push(line);
    },
  });
  const { token, world: scope } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  const where = "where world_id='" + scope.worldId + "'";
  for (const minutes of [60, 1440]) {
    trips.length = 0;
    const { value } = await call("play_act", { token, action: { kind: "sleep", minutes } });

    expect(value.outcome).toMatchObject({ status: "committed" });
    expect.soft(trips).toHaveLength(1);
    const reading = trips[0]!;
    expect.soft(reading.connections).toBeGreaterThan(0);
    expect.soft(reading.connections).toBeLessThanOrEqual(reading.roundTrips);
    expect.soft(reading.roundTrips).toBeLessThanOrEqual(minutes === 60 ? 20 : 60);
    const drink = "Keeper uses some of Cistern.";
    expect(value.perceived).toEqual(
      minutes === 60 ? ["Keeper moves about.", "Keeper stops.", drink] : [drink, drink],
    );
    expect(value.speech).toEqual([]);
    await remembered(sql, scope.worldId, minutes === 1440);
  }
  const commands = (prefix: string) =>
    log.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  expect(commands("memory attempt ")).toEqual(commands("memory saved "));
  expect(log.filter((line) => line === "memory held" || line === "memory read")).toEqual([
    "memory held",
    "memory read",
  ]);
  // The tide and its reaction must land before the process takes another minute.
  expect(
    JSON.parse(
      await sql(
        "select json_agg(event_type order by partition_sequence) from clockgrove.events " +
          where +
          " and simulation_time between 1440*60000 and 1441*60000" +
          " and event_type in ('weather.changed','process.command-attempted')",
      ),
    ),
  ).toEqual([
    "process.command-attempted",
    "weather.changed",
    "weather.changed",
    "process.command-attempted",
  ]);
  const picked = await call("play_act", {
    token,
    action: { kind: "carry", act: "pickup", thingId: lamp },
  });
  expect(picked.value.look.counted).toContainEqual(expect.objectContaining({ id: lamp, count: 2 }));
  const lit = await call("play_act", { token, action: { kind: "light", target: lamp } });
  expect(lit.value.outcome.status).toBe("committed");
  const spent = await call("play_act", { token, action: { kind: "sleep", minutes: 10 } });
  expect(spent.value.outcome).toMatchObject({ status: "committed", roused: "Night falls." });
  expect(spent.value.look.counted).toContainEqual(expect.objectContaining({ id: lamp, count: 0 }));
  const attempts = JSON.parse(
    await sql(
      "select json_agg(payload->'kernelEvent' order by partition_sequence) from clockgrove.events " +
        where +
        " and event_type='process.command-attempted'",
    ),
  );
  // Born at minute one. Two measures burn at minutes 1502 and 1503, then dusk
  // at minute 1510 cuts the final ten-minute wait short.
  expect(attempts).toHaveLength(1509);
  for (const [index, raw] of attempts.entries()) {
    const minute = index + 2;
    const event = decodeCanonicalNode(raw) as { payload: { commandId: string } };
    expect(event).toMatchObject({
      simulationTime: BigInt(minute) * 60000n,
      attribution: {
        effectiveActorId: "process:wick",
        principalId: "steward",
        immediateCauseId: event.payload.commandId,
      },
      payload: {
        processId: "wick",
        nextAt: BigInt(minute + 1) * 60000n,
        refusal:
          minute === 1502 || minute === 1503
            ? null
            : { code: "precondition-failed", path: "payload.when" },
      },
    });
  }
  const client = fixture!.runtime;
  const authorization = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: [...PRIVACY_CATEGORIES],
    }),
  };
  const partitionId = decodeOpaqueId(
    await sql("select partition_id from clockgrove.partition_states " + where),
    "PartitionId",
  );
  const replay = await verifyPartitionReplay(authorization, { ...scope, partitionId }, "exact", {
    events: new JournalRangeReader(
      new PostgreSqlJournalRangeSource(client, authorization),
      JOURNAL_EVENT_REGISTRY,
    ),
    snapshots: new PostgreSqlSnapshotStore(client),
    artifacts: new PostgreSqlArtifactStore(client),
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
  });
  expect(replay.mismatches).toEqual([]);
});

it("saves quiet minutes together in a world whose things are made of something", async (ctx) => {
  const { call, fixture, trips, passes } = await startWait(ctx, undefined, [
    { subject: lamp, fact: "material", value: "iron" },
  ]);
  const { token, world } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  await call("play_act", { token, action: { kind: "sleep", minutes: 5 } });
  trips.length = 0;
  const { value } = await call("play_act", { token, action: { kind: "sleep", minutes: 60 } });
  expect(value.outcome.status).toBe("committed");
  expect(trips).toHaveLength(1);
  expect(trips[0]!.roundTrips).toBeLessThanOrEqual(20);
  await covered(sql, world.worldId);
  // Nobody noticed anything, so no minute needed a pass of its own after the answer.
  expect(passes.length).toBeLessThanOrEqual(5);
  // Each minute still looks at the materials once. The world is born at minute one.
  expect(
    await sql(`select count(*),max(simulation_time)/60000 from clockgrove.events
      where world_id='${world.worldId}' and event_type='elements.changed'`),
  ).toBe("65|66");
});

it("groups silent minutes around eligible decay and ignores permanent trust", async (ctx) => {
  const policy = DEFAULT_RELATIONSHIP_POLICY_RESOURCE;
  const { call, fixture, trips } = await startWait(ctx, {
    ...policy,
    decayIntervalMs: 45 * 60000,
    types: { ...policy.types, trust: { ...policy.types.trust, decay: 0 } },
  });
  const { token, world } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  // The second hour starts with a due edge ahead. Only permanent trust
  // survives into the third.
  for (let hour = 0; hour < 3; hour++) {
    trips.length = 0;
    const { value } = await call("play_act", { token, action: { kind: "sleep", minutes: 60 } });
    expect(value.outcome.status).toBe("committed");
    expect(trips).toHaveLength(1);
    expect.soft(trips[0]!.roundTrips).toBeLessThanOrEqual(20);
    await covered(sql, world.worldId);
  }
  // Evidence at 100206 makes familiarity due at 2800206. The process
  // command at minute 47 is the first to cross that deadline.
  expect(
    JSON.parse(
      await sql(`select json_agg(json_build_array(
      r.actor_id,r.payload->>'type',r.payload->>'cause',r.simulation_time,
      case when r.payload->>'cause'='decay' then (select max(e.simulation_time)
        from clockgrove.events e where e.command_id=r.command_id) end)
      order by r.simulation_time,r.payload->>'type')
    from clockgrove.cognitive_events r where r.event_type='RelationshipRevised'`),
    ),
  ).toEqual([
    ["beacon.pilot", "familiarity", "evidence", 100206, null],
    ["beacon.pilot", "trust", "evidence", 100206, null],
    ["beacon.pilot", "familiarity", "decay", 2800206, 2820000],
    ["beacon.pilot", "familiarity", "decay", 5500206, 5520000],
  ]);
});

it("finishes a wait while the keeper's memory write is stalled", async (ctx) => {
  const { call, fixture } = await startWait(ctx);
  const sql = truthOf(fixture! as never);
  await sql(`create function stall_memory() returns trigger language plpgsql as $$
    begin
      perform pg_advisory_xact_lock_shared(3790);
      return new;
    end $$;
    create trigger stall_memory before insert on clockgrove.cognitive_events for each row
    when (new.event_type='EpisodeRecorded' and new.simulation_time=100000)
    execute function stall_memory();`);
  const gate = fixture!.runtime;
  await gate.query("select pg_advisory_lock(3790)");
  try {
    const { token } = (await call("play_start", { entry: "one" })).value;
    const { value } = await call("play_act", { token, action: { kind: "sleep", minutes: 60 } });
    expect(value.outcome.status).toBe("committed");
    expect(
      await sql(
        "select count(*) from pg_locks where locktype='advisory' and objid=3790 and not granted and database=(select oid from pg_database where datname=current_database())",
      ),
    ).toBe("1");
  } finally {
    await gate.query("select pg_advisory_unlock(3790)");
  }
});
