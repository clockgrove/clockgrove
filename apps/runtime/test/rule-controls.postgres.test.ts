import { encodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";

import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/rule-controls.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();

async function settle(owner: NativeWorldOwner) {
  expect(
    (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null)).body,
  ).toEqual({ settled: true });
}

async function weather(owner: NativeWorldOwner, id: string, rainIntensity: number) {
  expect(
    (
      await owner.submit({
        ...advanceCommand(owner.world, id, 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity },
      })
    ).status,
  ).toBe(200);
  await settle(owner);
}

async function suppressed(owner: NativeWorldOwner) {
  return owner.sql(`SELECT string_agg(trigger_command_id || '/' || rule_id || '/' || reason, ' '
                      ORDER BY trigger_command_id, rule_id)
                     FROM clockgrove.rule_firings
                    WHERE disposition = 'suppressed' AND command_id IS NULL`);
}

it.skipIf(!parent)("runs the rule controls on a native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture"),
);

it.skipIf(parent)("authorizes, journals and restores world rule controls", async () => {
  await withNativeWorldOwner(
    async (owner) => {
      const control = (id: string, type: string, ruleId?: string) => ({
        ...advanceCommand(owner.world, id, 0n, null),
        type,
        payload: { schemaVersion: 1, ...(ruleId === undefined ? {} : { ruleId }) },
      });
      const disableRise = control("disable-rise", "DisableRule", "beacon.rain-rise");
      expect(await owner.submit(control("denied", "DisableRule"))).toEqual({
        status: 403,
        body: encodeCanonicalNode({
          commandId: "denied",
          outcome: "rejected",
          value: { status: "denied", reasonCode: "runtime-grant-missing" },
          events: [],
        }),
      });
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-operate')",
      );
      expect((await owner.submit(control("invalid", "DisableRule", "unqualified"))).status).toBe(
        400,
      );
      const hash = () => owner.sql("SELECT state_hash FROM clockgrove.partition_states");
      const initial = await hash();
      expect((await owner.submit(disableRise)).status).toBe(200);
      expect((await owner.submit(disableRise)).status).toBe(200);
      expect(await hash()).toBe(initial);
      expect(
        await owner.sql(`SELECT command_id || '/' || (payload->>'ruleId') || '/' || (payload->>'enabled')
                              FROM clockgrove.events WHERE event_type = 'RuleControlChanged'`),
      ).toBe("disable-rise/beacon.rain-rise/false");
      await owner.replace(true);
      await weather(owner, "rise", 3000);
      expect(await suppressed(owner)).toBe("rise/beacon.rain-rise/disabled");
      expect((await owner.submit(control("disable-all", "DisableRule"))).status).toBe(200);
      expect(
        (await owner.submit(control("enable-rise", "EnableRule", "beacon.rain-rise"))).status,
      ).toBe(200);
      await weather(owner, "all", 4000);
      expect(await suppressed(owner)).toBe(
        "all/beacon.rain-fall/disabled all/beacon.rain-rise/disabled rise/beacon.rain-rise/disabled",
      );
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.rule_firings WHERE command_id IS NOT NULL",
        ),
      ).toBe("0");
      expect((await owner.submit(control("enable-all", "EnableRule"))).status).toBe(200);
      await weather(owner, "resume", 3000);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.rule_firings WHERE disposition = 'committed'",
        ),
      ).toBe("4");
    },
    { ruleExecution: "on" },
  );
});

it.skipIf(parent)(
  "records host-disabled firing evidence even when the world enables rules",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await weather(owner, "host-off", 3000);
        expect(await suppressed(owner)).toBe(
          "host-off/beacon.rain-fall/host-disabled host-off/beacon.rain-rise/host-disabled",
        );
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.rule_firings WHERE command_id IS NOT NULL",
          ),
        ).toBe("0");
      },
      { ruleExecution: "off" },
    );
  },
);
