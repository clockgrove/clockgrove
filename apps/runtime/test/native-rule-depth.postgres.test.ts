// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: The native owner limits inherited rule depth to the held time group at both narrow
//   and wide event budgets
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/native-rule-depth.postgres.test.ts";
// The departure and arrival groups each fit, but together exceed this event budget.
const SMALL_EVENT_BUDGET = 7;

it.skipIf(isNativeWorldOwnerChild())(
  "checks held rule depth on the native owner",
  () => runNativeWorldOwnerProcess(FILE, "fixture"),
  150_000,
);

async function advanceAfterRainChain(owner: NativeWorldOwner, maxEvents: number) {
  const settle = async () => {
    expect(
      (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null)).body,
    ).toEqual({ settled: true });
  };
  const pending = () =>
    owner.sql("SELECT coalesce(continuation_command_id, '') FROM clockgrove.partition_states");
  const rain = {
    ...advanceCommand(owner.world, "review-rain", 0n, null),
    type: "world.weather.set",
    payload: { schemaVersion: 2, rainIntensity: 3000 },
  };
  expect((await owner.submit(rain)).status).toBe(200);
  await settle();
  const advance = advanceCommand(owner.world, "review-advance", 160_000n, null, {
    maxInputs: 64,
    maxEvents,
  });
  expect((await owner.submit(advance)).status).toBe(200);
  await settle();
  if (maxEvents === SMALL_EVENT_BUDGET) {
    expect(await pending()).not.toBe("");
    expect(await owner.sql("SELECT simulation_time FROM clockgrove.partition_states")).toBe(
      "100000",
    );
    expect(await owner.sql("SELECT carry ? 'held' FROM clockgrove.rule_pass_cursors")).toBe("t");
    for (let chunk = 0; chunk < 4 && (await pending()) !== ""; chunk += 1) {
      expect((await owner.request("/resume", owner.scope)).status).toBe(200);
      await settle();
    }
  }
  expect(await pending()).toBe("");
  expect(await owner.sql("SELECT simulation_time FROM clockgrove.partition_states")).toBe("160000");
  return owner.sql(
    `SELECT string_agg(rule_id || '/' || simulation_time || '/' || depth || '/' || disposition
             || coalesce('/' || reason, ''), ' ' ORDER BY simulation_time, rule_id)
       FROM clockgrove.rule_firings WHERE rule_id IN ('beacon.on-choice', 'beacon.on-tide')`,
  );
}

it.skipIf(!isNativeWorldOwnerChild())(
  "resets the inherited depth after a held group as time advances",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const small = await advanceAfterRainChain(owner, SMALL_EVENT_BUDGET);
        await owner.reset();
        const large = await advanceAfterRainChain(owner, 256);
        expect(small).toBe(large);
        expect(small).toBe(
          "beacon.on-choice/100000/5/suppressed/depth beacon.on-tide/120000/1/committed " +
            "beacon.on-choice/160000/1/committed",
        );
      },
      { ruleExecution: "on" },
    );
  },
);
