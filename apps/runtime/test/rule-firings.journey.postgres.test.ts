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
const FILE = "apps/runtime/test/rule-firings.journey.postgres.test.ts";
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
  () => runNativeWorldOwnerProcess(FILE, "fixture", { timeoutMs: 150_000 }),
  180_000,
);

it.skipIf(parent)(
  "stops the mutually triggering rules at their depth bound and stores a redelivered firing once",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await weather(owner, "rise", 3000);
      await settle(owner);
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");
      // The same committed transition delivered again records and submits nothing more.
      await settle(owner, "rise");
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");
    });
  },
  120_000,
);

it.skipIf(parent)(
  "settles a firing whose command committed before the owner was lost, from its receipt",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      // Each pass fails after its firing's command is decided and before the firing is settled.
      await owner.request(`/scene/rule-fault?${query(owner)}&on=true`, null);
      await weather(owner, "rise", 3000);
      await settle(owner);
      expect(await chain(owner)).toBe("beacon.rain-rise/1/pending");
      // The owner is lost with its memory and storage; the next commit's pass resumes the firing.
      await owner.replace(true);
      await weather(owner, "calm", 0);
      await settle(owner);
      expect(await chain(owner)).toBe(CHAIN);
      expect(await once(owner)).toBe("0/4/4/0/true");
    });
  },
  120_000,
);
