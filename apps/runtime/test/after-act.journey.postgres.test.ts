// test-tier: 1
// test-reason: Native owner and disposable PostgreSQL
// test-seconds: 23
// test-claim: A warm act answers before one statement per rule or activation hint pass.
//   Due work and the act behind it save together and both rule passes follow the answer.
//   A firing adds its own save and settlement. Retry settles a saved act once.
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { configureAutonomousOwner } from "./world-owner/autonomous-parity.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

const file = "apps/runtime/test/after-act.journey.postgres.test.ts";
const rule = "record_place_rules";
const save = "commit_place_batch";
const settle = "settle_place_rule";

it.each(["fixture", "lamp-hall"])(
  "counts work after an act in %s",
  async (pack) => {
    if (!isNativeWorldOwnerChild())
      return runNativeWorldOwnerProcess(file, pack, { testNamePattern: `in ${pack}$` });
    const executions: RoundTrip[] = [];
    await withNativeWorldOwner(
      async (owner) => {
        const weather = async (key: string, rainIntensity: number) => {
          executions.length = 0;
          const reply = await owner.submit({
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity },
          });
          const answer = executions.length;
          expect(reply.status, JSON.stringify(reply.body)).toBe(200);
          // Same quiet wire as round-trips.ts. Asking the owner for settlement would itself send SQL.
          for (let seen = -1; seen !== executions.length; await setTimeout(500))
            seen = executions.length;
          const statements = executions.map(({ statement }) =>
            statement.includes("clockgrove.commit_place_batch(")
              ? save
              : (/clockgrove\.(\w+)/u.exec(statement)?.[1] ?? statement),
          );
          const act = ["check_caller", "prepare_world_act", save];
          if (key !== "warm") expect(statements.slice(0, act.length)).toEqual(act);
          // A pass may start while the answer travels, but the answer never waits for four firings.
          if (key === "rise") expect(answer).toBeLessThan(statements.length);
          return statements.slice(act.length);
        };
        await weather("warm", 100);
        const after = await weather("second", 200);
        if (pack === "lamp-hall") {
          await owner.sql(`INSERT INTO clockgrove.actor_activation_policies
        (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,configurations)
        SELECT tenant_id,world_id,timeline_id,space_id,'lamp.keeper-one',principal_id,
        '[{"id":"rain","kind":"subscription","eventType":"weather.changed","enabled":true}]'
        FROM clockgrove.world_memberships WHERE principal_id='principal-runtime' AND space_id='${owner.scope.spaceId}'`);
          expect(await weather("hint", 300)).toEqual(["activation_event_subscribers"]);
          expect(after).toEqual([]);
          return;
        }
        // Rain at 3000 and 4000 triggers the other intensity up to depth four.
        const firing = [rule, save, settle];
        expect(await weather("rise", 3000)).toEqual([
          ...firing,
          ...firing,
          ...firing,
          ...firing,
          rule,
        ]);
        expect(after).toEqual([rule]);

        await owner.sql("ALTER FUNCTION clockgrove.settle_place_rule RENAME TO unavailable");
        try {
          expect((await weather("fall", 4000)).slice(0, 3)).toEqual(firing);
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.rule_firings WHERE disposition='pending' AND trigger_command_id='fall'",
            ),
          ).toBe("1");
        } finally {
          await owner.sql("ALTER FUNCTION clockgrove.unavailable RENAME TO settle_place_rule");
        }
        await weather("calm", 500);
        const retry = `/scene/rule-passes?${new URLSearchParams(owner.scope)}&redeliver=calm`;
        for (const attempt of [1, 2]) {
          expect((await owner.request(retry, null)).body, `redelivery ${attempt}`).toEqual({
            settled: true,
          });
          expect(
            await owner.sql(`SELECT count(*) FROM clockgrove.rule_firings
            JOIN clockgrove.events USING (tenant_id,command_id)
            WHERE disposition='committed' AND event_type='weather.changed'`),
          ).toBe("8");
        }

        const wall = 1_000_000_000n;
        await configureAutonomousOwner(owner, wall, 4, false);
        for (const [type, payload] of [
          [
            "SetClockPolicy",
            {
              schemaVersion: 1,
              simulationMillisecondsPerWallMillisecond: 1,
              catchUpCapMs: 60_000n,
            },
          ],
          ["ResumeWorld", { schemaVersion: 1 }],
        ] as const)
          expect(
            (await owner.submit({ ...advanceCommand(owner.world, type, 0n, null), type, payload }))
              .status,
          ).toBe(200);
        await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null);
        await configureAutonomousOwner(owner, wall + 1n, 4, false);
        // A connection opened too early may still reach the proxy after the reply.
        // Check the start of the pass against both commit notifications as well.
        const order = `/scene/rule-fault?${new URLSearchParams(owner.scope)}&stage=order`;
        await owner.request(`${order}&on=true`, null);
        expect(await weather("due", 600)).toEqual([rule, rule]);
        expect((await owner.request(order, null)).body).toEqual({
          order: [expect.stringMatching(/^trusted:advance:/), "due", "pass", "pass"],
        });
      },
      { ruleExecution: "on", databaseDelay: { delayMs: 0, sent: wire([], undefined, executions) } },
    );
  },
  120_000,
);
