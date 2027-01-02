// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11.1
// test-claim: Native rule firings survive redelivery and owner replacement, drain pending pages,
//   stop at their depth limit, and apply one fan-out limit to a same-time group split across chunks
import { expect, it } from "vitest";

import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Issue 526 part 2: a committed transition fires the pack's rules after the commit, on the native
// owner and PostgreSQL. The fixture pack's `beacon.rain-rise` (3000 sets 4000) and `beacon.rain-fall`
// (4000 sets 3000) trigger each other; at maxDepth 4 both are traced depth-exceeded, before their
// conditions, so the last transition records two suppressed firings.
process.env.NATIVE_RULE_EXECUTION = "on";
const FILE = "apps/runtime/test/rule-firings.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();

const query = (owner: NativeWorldOwner) => new URLSearchParams(owner.scope).toString();
async function settle(owner: NativeWorldOwner, redeliver?: string) {
  const suffix = redeliver === undefined ? "" : `&redeliver=${encodeURIComponent(redeliver)}`;
  const settled = await owner.request(`/scene/rule-passes?${query(owner)}${suffix}`, null);
  expect(settled.body).toEqual({ settled: true });
}
async function weather(owner: NativeWorldOwner, key: string, rainIntensity: number) {
  const command = {
    ...advanceCommand(owner.world, key, 0n, null),
    type: "world.weather.set",
    payload: { schemaVersion: 2, rainIntensity },
  };
  expect((await owner.submit(command)).status).toBe(200);
}

/** The rain rules' firings in causal order: rule, depth, disposition and reason. */
const chain = (owner: NativeWorldOwner) =>
  owner.sql(
    `SELECT string_agg(rule_id || '/' || depth || '/' || disposition || coalesce('/' || reason, ''), ' ' ORDER BY depth, rule_id)
       FROM clockgrove.rule_firings WHERE rule_id LIKE 'beacon.rain-%'`,
  );
/**
 * Rows per firing and per rule command (each must be 1), the rule commands' committed receipts and
 * their weather changes, the firings whose trigger is not a committed command, and whether the
 * cursor reached the partition's head.
 */
const once = (owner: NativeWorldOwner) =>
  owner.sql(
    `SELECT (SELECT count(*) FROM clockgrove.rule_firings) - (SELECT count(DISTINCT firing_id) FROM clockgrove.rule_firings)
       || '/' || (SELECT count(*) FROM clockgrove.command_receipts receipt
                   JOIN clockgrove.rule_firings firing USING (tenant_id, command_id)
                  WHERE firing.rule_id LIKE 'beacon.rain-%' AND receipt.status = 'committed')
       || '/' || (SELECT count(*) FROM clockgrove.events event
                   JOIN clockgrove.rule_firings firing USING (tenant_id, command_id)
                  WHERE firing.rule_id LIKE 'beacon.rain-%' AND event.event_type = 'weather.changed')
       || '/' || (SELECT count(*) FROM clockgrove.rule_firings firing
                  WHERE NOT EXISTS (SELECT 1 FROM clockgrove.command_receipts receipt
                    WHERE receipt.tenant_id = firing.tenant_id AND receipt.command_id = firing.trigger_command_id
                      AND receipt.status = 'committed'))
       || '/' || (SELECT bool_and(cursor.covered_sequence = (SELECT max(partition_sequence) FROM clockgrove.events event
                    WHERE event.partition_id = cursor.partition_id))
                    FROM clockgrove.rule_pass_cursors cursor)`,
  );

const CHAIN =
  "beacon.rain-rise/1/committed beacon.rain-fall/2/committed beacon.rain-rise/3/committed " +
  "beacon.rain-fall/4/committed beacon.rain-fall/5/suppressed/depth beacon.rain-rise/5/suppressed/depth";

it.skipIf(!parent)(
  "runs the fixture pack's rules on the native owner",
  () =>
    runNativeWorldOwnerProcess(FILE, "fixture", {
      timeoutMs: 150_000,
      testNamePattern:
        "stops the mutually triggering|settles a firing whose command|returns at the advance deadline",
    }),
  180_000,
);

it.skipIf(!parent)("checks a continuation group on the native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference+rule-fanout", {
    testNamePattern: "holds a same-time group",
  }),
);

it.skipIf(parent)("holds a same-time group across chunks and an owner restart", async () => {
  await withNativeWorldOwner(async (owner) => {
    const at = BigInt(
      await owner.sql(
        "SELECT min(due_at) FROM clockgrove.partition_schedules WHERE kind = 'world.decision'",
      ),
    );
    const pendingChunk = () =>
      owner.sql("SELECT coalesce(continuation_command_id, '') FROM clockgrove.partition_states");
    const command = advanceCommand(owner.world, "group-advance", at, null, {
      maxInputs: 1,
      maxEvents: 256,
    });
    expect((await owner.submit(command)).status).toBe(200);
    await settle(owner);
    expect(await pendingChunk()).not.toBe("");
    expect(await owner.sql("SELECT carry ? 'held' FROM clockgrove.rule_pass_cursors")).toBe("t");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.rule_firings WHERE rule_id = 'fixture.on-choice'",
      ),
    ).toBe("0");
    await owner.replace(true);
    for (let chunk = 0; chunk < 8 && (await pendingChunk()) !== ""; chunk += 1) {
      expect((await owner.request("/resume", owner.scope)).status).toBe(200);
      await settle(owner);
    }
    expect(await pendingChunk()).toBe("");
    expect(await owner.sql("SELECT carry ? 'held' FROM clockgrove.rule_pass_cursors")).toBe("f");
    expect(
      await owner.sql(
        `SELECT count(*) || '/' || count(DISTINCT command_id) FROM clockgrove.events
         WHERE event_type = 'routine.selected' AND simulation_time = ${at}`,
      ),
    ).toBe("3/3");
    const effects = () =>
      owner.sql(
        `SELECT count(*) || '/' || count(*) FILTER (WHERE disposition = 'suppressed' AND reason = 'fanout')
         || '/' || count(*) FILTER (WHERE event.command_id = firing.trigger_command_id)
         FROM clockgrove.rule_firings firing
         JOIN clockgrove.events event ON event.event_id = firing.evidence->'eventIds'->>0
         WHERE firing.rule_id = 'fixture.on-choice' AND firing.simulation_time = ${at}`,
      );
    expect(await effects()).toBe("3/3/3");
    await settle(
      owner,
      await owner.sql(
        `SELECT command_id FROM clockgrove.events WHERE event_type = 'routine.selected'
         AND simulation_time = ${at} ORDER BY partition_sequence DESC LIMIT 1`,
      ),
    );
    expect(await effects()).toBe("3/3/3");
  });
});

it.skipIf(parent)(
  "stops the mutually triggering rules at their depth bound and stores a redelivered firing once",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await weather(owner, "rise", 3000);
      await settle(owner);
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");

      // The cursor already covers rise. A terminal receipt lets all seeded firings settle without
      // submitting commands or creating a later rule pass from new events.
      await owner.sql(
        `INSERT INTO clockgrove.rule_firings (
           tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
           trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id,
           disposition, principal_id
         )
         SELECT tenant_id, world_id, timeline_id, partition_id, 'rule-firing:recovery-' || n,
                'fixture.pending-recovery', rule_version, trigger_command_id, simulation_time,
                depth, trigger, evidence, intent, command_id, 'pending', principal_id
           FROM (SELECT * FROM clockgrove.rule_firings WHERE disposition = 'committed' LIMIT 1) AS firing
           CROSS JOIN generate_series(1, 65) AS n`,
      );
      const eventCount = await owner.sql("SELECT count(*) FROM clockgrove.events");
      await settle(owner, "rise");
      expect(
        await owner.sql(
          `SELECT count(*) || '/' || count(*) FILTER (WHERE disposition = 'committed')
             FROM clockgrove.rule_firings WHERE rule_id = 'fixture.pending-recovery'`,
        ),
      ).toBe("65/65");
      expect(await owner.sql("SELECT count(*) FROM clockgrove.events")).toBe(eventCount);
      // The same committed transition delivered again records and submits nothing more.
      await settle(owner, "rise");
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");
    });
  },
  120_000,
);

// The caller retries the absolute target after a lost pass, without another physical command.
it.skipIf(parent)(
  "settles a firing whose command committed before owner loss by retrying the paused clock",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const advance = () =>
        owner.request("/v1/runtime/clock/advance", { ...owner.scope, throughMs: 1 });
      const fault = (stage: string, on: boolean) =>
        owner.request(`/scene/rule-fault?${query(owner)}&on=${on}&stage=${stage}`, null);
      const catchingUp = { status: 503, body: { error: "world_catching_up" } };
      expect((await advance()).status).toBe(200);
      await fault("pass", true);
      await weather(owner, "rise", 3000);
      expect(await advance()).toEqual(catchingUp);
      expect(await chain(owner)).toBe("");

      // No new weather/clock command: this retry recovers the missing pass, but loses settlement.
      await fault("pass", false);
      // An expired recovery must not submit the firing even when its stalled pass later wakes.
      await fault("hold", true);
      const requestDeadlineMs = 30_000;
      await owner.request("/mailbox", {
        scope: owner.scope,
        bounds: { maxDepth: 32, requestDeadlineMs, retryAfterSeconds: 1 },
      });
      try {
        const advancing = advance();
        await expect.poll(async () => (await fault("status", false)).body).toEqual({ held: true });
        await owner.clock.advance(requestDeadlineMs);
        expect(await advancing).toMatchObject({
          status: 503,
          body: { error: "owner_mailbox_timeout" },
        });
      } finally {
        const released = await fault("hold", false);
        await owner.request("/mailbox", { scope: owner.scope, bounds: null });
        expect(released.body).toMatchObject({ held: true });
      }
      expect((await owner.request(`/scene/rule-passes?${query(owner)}`, null)).body).toEqual({
        settled: false,
      });
      expect(
        await owner.sql(`SELECT bool_and(p.head_sequence > coalesce(c.covered_sequence,s.fork_head_sequence,0))
        FROM clockgrove.timeline_partitions p JOIN clockgrove.partition_states s USING(tenant_id,timeline_id,partition_id)
        LEFT JOIN clockgrove.rule_pass_cursors c USING(tenant_id,timeline_id,partition_id)`),
      ).toBe("t");
      expect(await chain(owner)).toBe("");
      await fault("settle", true);
      expect(await advance()).toEqual(catchingUp);
      expect(await chain(owner)).toBe("beacon.rain-rise/1/pending");
      await owner.replace(true);
      const recovered = await advance();
      expect(recovered).toMatchObject({ status: 200, body: { commands: 0, complete: true } });
      expect(await advance()).toEqual(recovered);
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");
      // A later ordinary commit redelivers its usual notification without duplicating any effect.
      await weather(owner, "calm", 0);
      await settle(owner);
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");
    });
  },
);

it.skipIf(parent)(
  "returns at the advance deadline while a rule pass is held outside the mailbox",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const advance = (throughMs: number) =>
        owner.request("/v1/runtime/clock/advance", { ...owner.scope, throughMs });
      const warm = await advance(1);
      expect(warm.status).toBe(200);
      const target = Number((warm.body as { simulationTime: string }).simulationTime) + 1;
      await owner.request(`/scene/rule-fault?${query(owner)}&on=true&stage=hold`, null);
      await owner.request("/mailbox", {
        scope: owner.scope,
        bounds: { maxDepth: 32, requestDeadlineMs: 1500, retryAfterSeconds: 1 },
      });
      try {
        const advancing = advance(target);
        await expect
          .poll(() => owner.sql("SELECT simulation_time::text FROM clockgrove.partition_states"))
          .toBe(String(target));
        // A normal request can use the owner before its predecessor's rule pass is released.
        expect(
          (
            await owner.request("/inspect", {
              ...owner.scope,
              commandId: "inspect-during-rule-pass",
            })
          ).status,
        ).toBe(200);
        expect(await advancing).toMatchObject({
          status: 503,
          body: { error: "owner_mailbox_timeout" },
        });
      } finally {
        await owner.request(`/scene/rule-fault?${query(owner)}&on=false&stage=hold`, null);
        await owner.request("/mailbox", { scope: owner.scope, bounds: null });
      }
      const recovered = await advance(target);
      const pendingAtTarget = await owner.sql(`SELECT EXISTS (
        SELECT 1 FROM clockgrove.partition_schedules
        WHERE status = 'pending' AND due_at <= ${target} AND kind = 'world.decision'
      )`);
      // The weather reaction can schedule a decision at the reached time after the clock's own step.
      if (pendingAtTarget === "t")
        expect(
          await owner.sql(`SELECT EXISTS (SELECT 1 FROM clockgrove.partition_schedules schedule
          JOIN clockgrove.rule_firings firing ON firing.tenant_id = schedule.tenant_id
            AND firing.command_id = schedule.scheduled_by_command_id
          WHERE schedule.due_at = ${target} AND schedule.kind = 'world.decision'
            AND schedule.status = 'pending' AND firing.disposition = 'committed')`),
        ).toBe("t");
      expect(recovered).toMatchObject({
        status: 200,
        body: {
          simulationTime: String(target),
          complete: pendingAtTarget === "f",
        },
      });
      const next = await advance(target);
      expect(next).toMatchObject({
        status: 200,
        body: { simulationTime: String(target), complete: true },
      });
      expect(await advance(target)).toMatchObject({
        status: 200,
        body: { ...(next.body as object), commands: 0 },
      });
    });
  },
);
