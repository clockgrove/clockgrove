// test-tier: 2
// test-seconds: 600
// test-claim: 10,000 mixed acts through a place's memory and batches, its database next door and about 33 ms away each way, leave the rows, answers and replays today's per-command journal leaves
import {
  createPartitionSnapshot,
  decodeClockCommand,
  isClockCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  MemoryR2Bucket,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlPlaceJournal,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { beforeEach, expect, it, vi } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { PostgreSqlCommandOwner, type WorldCommandInput } from "../src/world-commands.js";
import {
  advanceCommand,
  byKey,
  connectionString,
  type DatabaseFixture,
  provisionTestWorld,
  type TestWorld,
  testWorld,
  truthOf,
} from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";

// Issue 1968, entry 5: one-time work (docs in its PR). Every act goes in through the owner's own
// `submit`, once with the place's memory and once without, at the same fixed wall times on a clock
// that runs, so the characters' reactions and the world's schedules fall due between the acts.

// An act is refused for time when the host is slow. Sent again beside later acts, it would go in
// after them, which the old path, one act at a time, cannot show. So the clock that budget reads (in
// world-commands.ts) stands still, on both paths; every other reader keeps the real one.
const real = performance.now.bind(performance);
beforeEach(() => {
  vi.restoreAllMocks();
  const at = real();
  vi.spyOn(performance, "now").mockImplementation(() =>
    (new Error().stack ?? "").includes("world-commands") ? at : real(),
  );
});

const COUNT = Number(process.env.PLACE_PARITY_ACTS ?? 10_000);
/** Of them, in Wickerfold, whose visitors hold plots and trade. */
const TRADING = COUNT / 5;
const WALL = 1_700_000_000_000n;
/** The SpaceDO mailbox's client bound. */
const IN_FLIGHT = 32;

interface Step {
  readonly key: string;
  readonly by: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly wall: bigint;
  /** It names the revision it expects: the one today's path finds once the due work before it ran. */
  readonly at?: true;
}
type Plan = (state: { offers: readonly string[] }) => Omit<Step, "key" | "wall">;

const mobility = (action: object) => ({
  type: "visitor.mobility",
  payload: { action },
  at: true as const,
});
const commons = (action: object) => ({ type: "visitor.commons", payload: { action } });
const persona = (name: string) => `${name}-persona`;

/** Rounds of speech, moves, takes, gifts, drops, weather and refusals, by three visitors in turn. */
function visiting(index: number): Plan {
  const round = Math.floor(index / 12);
  const by = ["ann", "bob", "cat"][round % 3]!;
  const other = ["ann", "bob", "cat"][(round + 1) % 3]!;
  const to = { kind: "persona", personaId: persona(other) };
  const objectId = ["beacon.hammer", "visitor-object-9", "beacon.axe-01"][(round >> 2) % 3]!;
  const kinds: Omit<Step, "key" | "wall">[] = [
    { by, ...mobility({ kind: "pickup", objectId }) },
    { by, type: "visitor.say", payload: { text: `Fine day, number ${index}.` } },
    { by, type: "world.weather.set", payload: { schemaVersion: 2, rainIntensity: index % 10_000 } },
    { by, type: "visitor.whisper", payload: { text: `Psst ${index}`, recipient: to } },
    { by, ...mobility({ kind: "give", objectId, recipient: to }) },
    { by: other, ...mobility({ kind: "drop", objectId }) },
    { by, type: "world.weather.set", payload: { schemaVersion: 2, rainIntensity: -5 } },
    { by, type: "visitor.move", payload: { exit: "north" } },
    { by, type: "visitor.whisper", payload: { text: "Still there?", recipient: to } },
    { by, type: "visitor.emote", payload: { text: "waves" } },
    { by, type: "visitor.move", payload: { exit: "south" } },
    { by, type: "visitor.move", payload: { exit: "nowhere" } },
  ];
  return () => kinds[index % kinds.length]!;
}

const PLOTS = ["wick.plot-green-1", "wick.plot-green-2"];
/** Two neighbours claim plots, then in rounds water, harvest, offer, accept, decline and withdraw. */
function trading(index: number): Plan {
  const mine = Math.floor(index / 12) % 2;
  const [by, other] = mine === 0 ? ["ann", "bob"] : ["bob", "ann"];
  if (index < 2)
    return () => ({
      by: ["ann", "bob"][index]!,
      ...commons({ kind: "plot-claim", plotId: PLOTS[index]! }),
    });
  return ({ offers }) => {
    const tradeId = offers.at(-1) ?? "visitor-offer-0";
    const plotId = PLOTS[mine]!;
    const swap = { give: "water", giveQuantity: 1, want: "water", wantQuantity: 1 };
    const kinds: Omit<Step, "key" | "wall">[] = [
      { by, ...commons({ kind: "trade-offer", to: persona(other), ...swap }) },
      { by: other, ...commons({ kind: "trade-accept", tradeId }) },
      { by, ...commons({ kind: "trade-offer", to: persona(other), ...swap }) },
      { by, ...commons({ kind: "trade-accept", tradeId }) },
      { by: other, ...commons({ kind: "trade-decline", tradeId }) },
      { by, ...commons({ kind: "trade-offer", to: "wick.bettany", ...swap, want: "food" }) },
      { by, ...commons({ kind: "trade-withdraw", tradeId }) },
      { by, ...commons({ kind: "trade-offer", to: persona(other), ...swap, give: "food" }) },
      { by, type: "visitor.say", payload: { text: `Trade you, ${index}?` } },
      { by, type: "world.weather.set", payload: { schemaVersion: 2, rainIntensity: index } },
      {
        by,
        ...commons(
          index % 60 === 10
            ? { kind: "plot-water", plotId, quantity: 1 }
            : { kind: "plot-harvest", plotId, quantity: 1 },
        ),
      },
      {
        by,
        type: "visitor.whisper",
        payload: { text: "Psst", recipient: { kind: "persona", personaId: persona("nobody") } },
      },
    ];
    return kinds[index % kinds.length]!;
  };
}

const untimed = (value: unknown) =>
  JSON.stringify(value, (key, item: unknown) =>
    key === "recordedAt" ? undefined : typeof item === "bigint" ? `${item}n` : byKey(item),
  );

/** One database with the world, its visitors and its running clock, and how to send it acts. */
async function side(fixture: DatabaseFixture, world: TestWorld, speed: number, url: string) {
  await applyMigrations(fixture.tools, fixture.environment);
  const provisioned = await provisionTestWorld(fixture, world, "ann");
  const { target, route } = provisioned.partition;
  const scope = { ...target, spaceId: route.spaceId };
  const sql = truthOf(fixture);
  const grants = ["runtime:world-command", "runtime:world-clock"];
  const privacy = provisioned.authorization.privacyCeiling;
  for (const name of ["ann", "bob", "cat"])
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
        VALUES ('${target.tenantId}','${name}') ON CONFLICT DO NOTHING;
      INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${target.tenantId}','${target.worldId}','${target.timelineId}','${route.spaceId}','${name}','${name}-member','${persona(name)}',ARRAY['member'],ARRAY['${grants.join("','")}'],'${JSON.stringify(privacy)}',now())`);
  const context = (name: string, key: string) =>
    constructTrustedExecutionContext({
      version: 1,
      ...scope,
      principalId: name,
      worldMembershipId: `${name}-member`,
      personaId: persona(name),
      roles: ["member"],
      grants,
      privacyCeiling: privacy,
      callerKind: "person",
      facts: {},
      authentication: {
        method: "issuer-token",
        issuer: "fixture",
        authenticatedAt: 0,
        expiresAt: 1000,
      },
      correlationId: `correlation-${key}`,
      requestId: key,
      codeVersion: "test",
      protocolVersion: 1,
    });
  /** As the SpaceDO's `withOwner`: each piece of work has its own connection, opened if it asks. */
  const connection = <T>(work: (client: PostgreSqlClient) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(url, work);
  const withOwner = <T>(work: (owner: PostgreSqlCommandOwner) => Promise<T>) =>
    connection((client) => work(new PostgreSqlCommandOwner(client)));
  const generation = await withOwner(async (owner) =>
    owner.claimClockOwner(scope, "owner-a", await owner.clockOwnerGeneration(scope)),
  );
  const submit = (
    step: Step,
    revision: bigint | null,
    place?: Parameters<PostgreSqlCommandOwner["submit"]>[4],
  ) => {
    const base = advanceCommand(world, step.key, 0n, revision);
    const command = {
      ...base,
      type: step.type,
      payload: { schemaVersion: 1, ...step.payload },
    } as unknown as CommandEnvelope<string, unknown>;
    const input: WorldCommandInput = {
      scope,
      epochs: { routingEpoch: 0n, authorityEpoch: 0n },
      command,
      ...(isClockCommand(step.type)
        ? { clockCommand: decodeClockCommand(step.type, command.payload) }
        : {}),
    };
    // A client told the world is catching up, or that the database was slow, sends its act again.
    const send = async (): Promise<unknown> => {
      try {
        return await withOwner((owner) =>
          owner.submit(input, context(step.by, step.key), () => step.wall, generation, place),
        );
      } catch (error) {
        if (["WorldCatchingUpError", "JournalTimeoutError"].includes((error as Error).name))
          return send();
        // Only a refusal both paths give alike may be thrown; the comparison holds them to it.
        return { thrown: (error as Error).name, message: (error as Error).message };
      }
    };
    return send();
  };
  const controls = [
    [
      "SetClockPolicy",
      { simulationMillisecondsPerWallMillisecond: speed, catchUpCapMs: 31_536_000_000n },
    ],
    ["ResumeWorld", {}],
  ] as const;
  for (const [type, payload] of controls)
    expect(
      await submit(
        {
          key: `start-${type}`,
          by: "ann",
          type,
          payload,
          wall: WALL,
        },
        null,
      ),
    ).toMatchObject({ outcome: "committed" });
  const partition = { ...target, partitionId: route.partitionId };
  const reading = <T>(work: (ports: Parameters<typeof verifyPartitionReplay>[3]) => Promise<T>) =>
    connection((client) =>
      work({
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, provisioned.authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client, { bucket }),
      }),
    );
  const bucket = new MemoryR2Bucket();
  return {
    scope,
    sql,
    generation,
    connection,
    withOwner,
    submit,
    snapshot: () =>
      reading((ports) => createPartitionSnapshot(provisioned.authorization, partition, ports)),
    /** From birth, and from the snapshot taken half way, each against the live state. */
    replay: () =>
      reading((ports) =>
        verifyPartitionReplay(provisioned.authorization, partition, "diagnostic", ports),
      ),
  };
}
type Side = Awaited<ReturnType<typeof side>>;

/** Every table's rows as digests, without wall times, transaction stamps and random trace IDs. */
async function rowDigests({ sql }: Side) {
  const columns = JSON.parse(
    await sql(`SELECT jsonb_object_agg(table_name, dropped) FROM (
      SELECT c.table_name, coalesce(jsonb_agg(c.column_name) FILTER (WHERE c.data_type LIKE 'timestamp%'
        OR c.data_type = 'xid8' OR c.column_name IN ('transaction_id','journal_position','trace_id','event_bytes')), '[]') AS dropped
      FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'clockgrove' AND t.table_type = 'BASE TABLE' GROUP BY c.table_name) x`),
  ) as Record<string, string[]>;
  const digests: Record<string, string> = {};
  for (const [table, dropped] of Object.entries(columns)) {
    // A receipt's result lists its events, each with the wall time it was recorded at.
    const row = `(to_jsonb(t) - ARRAY[${dropped.map((name) => `'${name}'`).join(",")}]::text[])::text`;
    const text = `regexp_replace(${row}, '"recordedAt": "[^"]*"', '"recordedAt": ""', 'g')`;
    digests[table] = await sql(
      `SELECT count(*) || ' ' || coalesce(md5(string_agg(md5(${text}), '' ORDER BY md5(${text}))), '') FROM clockgrove.${table} t`,
    );
  }
  return Object.fromEntries(
    Object.entries(digests)
      .filter(([, value]) => !/^0\b/u.test(value))
      .sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

async function compare(name: string, plans: readonly Plan[], speed: number, stepMs: bigint) {
  const world = await testWorld(name);
  const withSide = <T>(delayMs: number | undefined, run: (it: Side) => Promise<T>): Promise<T> =>
    withDisposableDatabase(
      (
        fixture: DatabaseFixture & {
          withLoopbackTransport<R>(operation: (port: number) => Promise<R>): Promise<R>;
        },
      ) => {
        const local = connectionString(fixture.environment);
        if (delayMs === undefined) return side(fixture, world, speed, local).then(run);
        return fixture.withLoopbackTransport(async (port) => {
          const distance = await distantDatabase(port, { delayMs });
          const url = connectionString({
            ...fixture.environment,
            PGPORT: String(distance.port),
            PGPASSWORD: fixture.environment.PGPASSWORD ?? "local-fixture",
          });
          try {
            return await run(await side(fixture, world, speed, url));
          } finally {
            await distance.close();
          }
        });
      },
      { deadlineMs: 90 * 60_000 },
    );
  const wall = (index: number) => WALL + stepMs * BigInt(index + 1);
  const half = plans.length >> 1;
  const finish = async (it: Side, answers: readonly unknown[], started: number) => {
    const seconds = Math.round((performance.now() - started) / 1000);
    const replay = await it.replay();
    expect(replay.mismatches).toEqual([]);
    expect(replay.verified).toBe(true);
    expect(replay.fromSnapshot?.eventsApplied).toBeGreaterThan(0);
    const reactions = Number(
      await it.sql(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:advance:%'",
      ),
    );
    return {
      answers: answers.map(untimed),
      rows: await rowDigests(it),
      state: await it.sql(
        "SELECT state_hash || ' ' || document_hash || ' ' || covered_head_sequence FROM clockgrove.partition_states",
      ),
      reactions,
      seconds,
      replayed: [replay.full.eventsApplied, replay.fromSnapshot?.eventsApplied],
    };
  };

  // Today's path first: it fixes each act and the revision it names.
  const steps: Step[] = [];
  const revisions: (bigint | null)[] = [];
  const today = await withSide(undefined, async (it) => {
    const started = performance.now();
    const answers: unknown[] = [];
    let offers: string[] = [];
    for (const [index, plan] of plans.entries()) {
      const step = { key: `act-${index}`, wall: wall(index), ...plan({ offers }) };
      let revision: bigint | null = null;
      if (step.at) {
        // The due work before the act, as the act itself would run it.
        await it.withOwner((owner) => owner.catchUpToEarned(it.scope, step.wall, it.generation));
        revision = BigInt(await it.sql("SELECT revision FROM clockgrove.partition_states"));
      }
      steps.push(step);
      revisions.push(revision);
      const answer = await it.submit(step, revision);
      answers.push(answer);
      const text = untimed(answer);
      offers = [...offers, ...(text.match(/visitor-offer-\d+/gu) ?? [])].slice(-4);
      if (index === half) await it.snapshot();
    }
    return finish(it, answers, started);
  });

  const inPlace = (delayMs: number | undefined) =>
    withSide(delayMs, async (it) => {
      const journal = new PostgreSqlPlaceJournal((work) => it.connection(work), {
        ownerGeneration: it.generation,
      });
      const started = performance.now();
      const answers: Promise<unknown>[] = [];
      const waiting = new Set<Promise<unknown>>();
      for (const [index, step] of steps.entries()) {
        while (waiting.size >= IN_FLIGHT) await Promise.race(waiting);
        // The next act starts once this one is in the memory, as the owner's mailbox lets it.
        const stepped = Promise.withResolvers<void>();
        const answer = it.submit(step, revisions[index]!, {
          journal,
          stepped: () => stepped.resolve(),
        });
        answers.push(answer);
        waiting.add(answer);
        void answer.finally(() => waiting.delete(answer));
        await Promise.race([stepped.promise, answer]);
        if (index === half) {
          await Promise.all(waiting);
          await it.snapshot();
        }
      }
      const result = await finish(it, await Promise.all(answers), started);
      return {
        ...result,
        batches: journal.batchesWritten,
        written: journal.actsWritten,
        loads: journal.loads,
      };
    });
  const kinds: Record<string, number> = {};
  for (const [index, step] of steps.entries()) {
    const answer = JSON.parse(today.answers[index]!) as { outcome?: string; thrown?: string };
    const action = (step.payload.action as { kind?: string } | undefined)?.kind;
    const key = `${action ?? step.type}: ${answer.thrown ?? answer.outcome}`;
    kinds[key] = (kinds[key] ?? 0) + 1;
  }
  const report = {
    world: name,
    acts: steps.length,
    kinds,
    today: { ...today, answers: undefined },
  };
  process.stdout.write(`place parity ${JSON.stringify(report)}\n`);
  for (const [distance, place] of await Promise.all(
    [undefined, 33].map(async (delayMs) => [delayMs ?? 0, await inPlace(delayMs)] as const),
  )) {
    process.stdout.write(
      `place parity ${JSON.stringify({ world: name, databaseDelayMs: distance, ...place, answers: undefined })}\n`,
    );
    const differs = place.answers.findIndex((answer, index) => answer !== today.answers[index]);
    if (differs >= 0)
      expect(place.answers[differs], `answer ${differs} ${untimed(steps[differs])}`).toBe(
        today.answers[differs],
      );
    expect(place.state).toBe(today.state);
    expect(place.rows).toEqual(today.rows);
    expect(place.reactions).toBe(today.reactions);
    expect(place.replayed).toEqual(today.replayed);
    // It did go in batches, on a memory kept between them.
    expect(place.written).toBeGreaterThan(steps.length * 0.8);
    expect(place.batches).toBeLessThan(place.written / 4);
  }
  expect(today.reactions).toBeGreaterThan(plans.length / 20);
}

const joins = (names: readonly string[]): Plan[] =>
  names.map((by) => () => ({ by, type: "visitor.join", payload: {} }));

it("leaves what today's journal leaves after the visitors' acts", { timeout: 5_400_000 }, () =>
  compare(
    "fixture+visitors",
    [
      ...joins(["ann", "bob", "cat"]),
      ...Array.from({ length: COUNT - TRADING - 3 }, (_, index) => visiting(index)),
    ],
    1,
    2_000n,
  ),
);

it("leaves what today's journal leaves after the neighbours' trades", { timeout: 5_400_000 }, () =>
  compare(
    "wickerfold",
    [
      ...joins(["ann", "bob"]),
      ...Array.from({ length: TRADING - 2 }, (_, index) => trading(index)),
    ],
    60,
    1_000n,
  ),
);
