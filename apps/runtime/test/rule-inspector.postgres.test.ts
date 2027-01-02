// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: The native journal links to scoped rule decisions, receipts and bounded child firings
//   without disclosing foreign IDs
import { RULE_FIRING_CHILD_PAGE, type RuleFiringView } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import type { JournalPage } from "../src/journal-inspector.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

process.env.NATIVE_RULE_EXECUTION = "on";
const FILE = "apps/runtime/test/rule-inspector.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
const grant = "runtime:world-inspect";
const fixtureId = (id: number) => `rule-firing:${id.toString(16).padStart(64, "0")}`;

/** Two real foreign scopes, one sharing the caller's tenant, with their own trigger receipts. */
async function seedForeignFirings(owner: NativeWorldOwner) {
  await owner.sql(`
    CREATE TEMP TABLE foreign_firings AS
      SELECT * FROM (VALUES
        ('${owner.scope.tenantId}', 'foreign-world', 'foreign-timeline', '${fixtureId(101)}'),
        ('foreign-tenant', '${owner.scope.worldId}', '${owner.scope.timelineId}', '${fixtureId(102)}')
      ) AS scope(tenant_id, world_id, timeline_id, firing_id);
    INSERT INTO clockgrove.tenants (tenant_id, display_name)
      VALUES ('foreign-tenant', 'Foreign fixture');
    INSERT INTO clockgrove.worlds (tenant_id, world_id)
      SELECT tenant_id, world_id FROM foreign_firings;
    INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
      SELECT tenant_id, world_id, timeline_id FROM foreign_firings;
    INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
      SELECT tenant_id, world_id, timeline_id, 'foreign-partition', '${owner.scope.spaceId}'
      FROM foreign_firings;
    INSERT INTO clockgrove.command_receipts
      (tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
       attribution, action_id, correlation_id, expected)
      SELECT tenant_id, 'foreign-trigger', 'foreign-request-hash', ''::bytea,
        jsonb_build_object('tenantId', tenant_id, 'worldId', world_id, 'timelineId', timeline_id,
          'kind', 'world', 'id', world_id), 'pending', 'attributed',
        jsonb_build_object('effectiveActorId', world_id, 'causalRootActionId', firing_id), firing_id, firing_id, '{}'
      FROM foreign_firings;
    INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome,
      world_id, timeline_id, action_id, attribution, inputs)
      SELECT tenant_id, firing_id, command_id, 'allow', world_id, timeline_id, action_id, attribution, '{}'
      FROM foreign_firings JOIN clockgrove.command_receipts USING (tenant_id)
      WHERE command_id = 'foreign-trigger';
    UPDATE clockgrove.command_receipts r SET status = 'committed', committed_at = now(),
      authority_decision_id = f.firing_id FROM foreign_firings f
      WHERE r.tenant_id = f.tenant_id AND r.command_id = 'foreign-trigger';
    INSERT INTO clockgrove.rule_firings
      (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
       trigger_command_id, simulation_time, depth, trigger, evidence, disposition, reason, principal_id, settled_at)
      SELECT tenant_id, world_id, timeline_id, 'foreign-partition', firing_id, 'foreign-rule', 1,
        'foreign-trigger', 0, 1, '{"kind":"event","key":"foreign-event","firedAt":"0"}'::jsonb,
        jsonb_build_object('firingKey', 'foreign-rule@1/0/0', 'outcome', 'depth-exceeded',
          'eventIds', '[]'::jsonb, 'ordinal', 0, 'evaluation',
          '{"bindings":null,"condition":null,"budget":{"maxDepth":1,"maxFanout":1,"cooldownMs":"0","lastFiredAt":null,"candidateIntents":null}}'::text),
        'suppressed', 'depth', 'system:world:' || world_id, now()
      FROM foreign_firings;
  `);
}

it.skipIf(!parent)("serves scoped rule evidence on the native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture"),
);

it.skipIf(parent)(
  "follows a journal firing to recorded decisions, receipts and bounded children",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const trigger = {
        ...advanceCommand(owner.world, "inspect-rise", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 3000 },
      };
      expect((await owner.submit(trigger)).status).toBe(200);
      const query = new URLSearchParams(owner.scope).toString();
      expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
        settled: true,
      });
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants = array_append(grants, '${grant}')`,
      );

      const journal = await owner.request("/v1/runtime/journal", {
        schemaVersion: 1,
        ...owner.scope,
      });
      expect(journal.status).toBe(200);
      const events = (journal.body as JournalPage).events;
      const triggerEvent = events.find(
        (event) => event.commandId === trigger.commandId && event.type === "weather.changed",
      );
      expect(triggerEvent).toBeDefined();
      const firstId = await owner.sql(
        "SELECT firing_id FROM clockgrove.rule_firings WHERE depth = 1",
      );
      const link = events.find((event) => event.ruleFiringId === firstId);
      expect(link?.type).toBe("weather.changed");
      const read = (ruleFiringId: string, after?: string) =>
        owner.request("/v1/runtime/rule-firings/read", {
          version: 1,
          ...owner.scope,
          ruleFiringId,
          ...(after === undefined ? {} : { after }),
        });
      const readView = async (id: string, after?: string) => {
        const response = await read(id, after);
        expect(response.status).toBe(200);
        return response.body as RuleFiringView;
      };
      const firing = await readView(link!.ruleFiringId!);
      expect(firing).toMatchObject({
        ruleFiringId: firstId,
        ruleId: "beacon.rain-rise",
        ruleVersion: 1,
        triggerCommandId: trigger.commandId,
        depth: 1,
        trigger: { kind: "event", firedAt: triggerEvent!.simulationTime },
        disposition: "committed",
        reason: null,
        commandId: link!.commandId,
        intent: { commandType: "world.weather.set", commandVersion: 2, command: expect.any(Array) },
        commandReceipt: {
          commandId: link!.commandId,
          status: "committed",
          result: expect.anything(),
        },
        evidence: {
          outcome: "emitted",
          eventIds: [triggerEvent!.eventId],
          evaluation: {
            bindings: [],
            condition: [
              { path: "$.left", value: { type: "integer", value: "3000" } },
              { path: "$.right", value: { type: "integer", value: "3000" } },
              { path: "$", value: { type: "boolean", value: true } },
            ],
            budget: {
              maxDepth: 4,
              maxFanout: 1,
              cooldownMs: "0",
              lastFiredAt: null,
              candidateIntents: 1,
            },
          },
        },
        after: null,
      });
      expect(firing.commandReceipt).not.toHaveProperty("committedEventIds");
      const [childId] = firing.childFiringIds;
      expect(firing.childFiringIds).toHaveLength(1);
      expect(await readView(childId!)).toMatchObject({
        ruleId: "beacon.rain-fall",
        triggerCommandId: firing.commandId,
        depth: 2,
      });
      const suppressedId = await owner.sql(
        "SELECT firing_id FROM clockgrove.rule_firings WHERE disposition = 'suppressed' LIMIT 1",
      );
      expect(await readView(suppressedId)).toMatchObject({
        disposition: "suppressed",
        reason: "depth",
        commandId: null,
        commandReceipt: null,
        evidence: { evaluation: { bindings: null, condition: null, budget: { maxDepth: 4 } } },
        childFiringIds: [],
      });

      // Many children of the real command exercise the keyset.
      await owner.sql(`
      INSERT INTO clockgrove.rule_firings
        (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
         trigger_command_id, simulation_time, depth, trigger, evidence, disposition, reason, principal_id, settled_at)
      SELECT tenant_id, world_id, timeline_id, partition_id, 'rule-firing:' || lpad(to_hex(n), 64, '0'),
        rule_id, rule_version, trigger_command_id, simulation_time, depth, trigger, evidence,
        'suppressed', 'depth', principal_id, now()
      FROM clockgrove.rule_firings CROSS JOIN generate_series(1, 65) AS n WHERE firing_id = '${childId}'`);
      const first = await readView(firstId);
      expect(first.childFiringIds).toHaveLength(RULE_FIRING_CHILD_PAGE);
      expect(first.after).toBe(fixtureId(64));
      const second = await readView(firstId, first.after!);
      expect(second.childFiringIds).toEqual([fixtureId(65), childId]);
      expect(second.after).toBeNull();

      await seedForeignFirings(owner);
      const absent = await read(fixtureId(100));
      expect(absent).toEqual({ status: 404, body: { error: "rule_firing_not_found" } });
      expect(await read(fixtureId(101))).toEqual(absent);
      expect(await read(fixtureId(102))).toEqual(absent);

      const ceiling = (allowedCategories: string[]) =>
        owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling = '${JSON.stringify({ version: 1, allowedCategories })}'`,
        );
      await ceiling(["operator_evidence"]);
      expect((await readView(firstId)).commandReceipt).not.toHaveProperty("result");
      await ceiling(["public_scene"]);
      const denied = { status: 403, body: { error: "authorization_refused" } };
      expect(await read(firstId)).toEqual(denied);
      await ceiling(["public_scene", "operator_evidence"]);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants = array_remove(grants, '${grant}')`,
      );
      expect(await read(firstId)).toEqual(denied);

      expect(
        await owner.sql(`
      SELECT string_agg(decision || '/' || reason_code, ',' ORDER BY decision, reason_code)
      FROM (SELECT DISTINCT decision, reason_code FROM clockgrove.inspector_accesses
        WHERE subject = 'rule-firing') AS accesses
    `),
      ).toBe("allow/not-found,allow/served,deny/authority-mismatch,deny/runtime-grant-missing");
    });
  },
);
