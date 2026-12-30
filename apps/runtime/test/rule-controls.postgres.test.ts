// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 22
// test-claim: Authorized journaled settings survive native owner replacement, use the first event
//   cutoff across empty continuations, suppress one rule or the world, and record host-disabled
//   triggers without commands
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  encodePartitionState,
  plainValue,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore, PostgreSqlRuleFiringStore } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";

import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { replaceStoredState } from "./stored-state.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/rule-controls.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();

function ruleControl(owner: NativeWorldOwner, id: string, type: string, ruleId?: string) {
  return {
    ...advanceCommand(owner.world, id, 0n, null),
    type,
    payload: { schemaVersion: 1, ...(ruleId === undefined ? {} : { ruleId }) },
  };
}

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
  runNativeWorldOwnerProcess(FILE, "fixture", {
    testNamePattern: "authorizes, journals and restores|records host-disabled firing evidence",
  }),
);

it.skipIf(parent)("authorizes, journals and restores world rule controls", async () => {
  await withNativeWorldOwner(
    async (owner) => {
      const disableRise = ruleControl(owner, "disable-rise", "DisableRule", "beacon.rain-rise");
      expect(await owner.submit(ruleControl(owner, "denied", "DisableRule"))).toEqual({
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
      expect(
        (await owner.submit(ruleControl(owner, "invalid", "DisableRule", "unqualified"))).status,
      ).toBe(400);
      const hash = () => owner.sql("SELECT state_hash FROM clockgrove.partition_states");
      const initial = await hash();
      expect((await owner.submit(disableRise)).status).toBe(200);
      expect((await owner.submit(disableRise)).status).toBe(200);
      expect(await hash()).toBe(initial);
      expect(
        await owner.sql(`SELECT command_id || '/' || (payload->>'ruleId') || '/' || (payload->>'enabled')
                              FROM clockgrove.events WHERE event_type = 'RuleControlChanged'`),
      ).toBe("disable-rise/beacon.rain-rise/false");
      expect(
        await owner.sql(`SELECT principal_id FROM clockgrove.events
                          WHERE command_id = 'disable-rise' AND event_type = 'RuleControlChanged'`),
      ).toBe("principal-runtime");
      await owner.replace(true);
      await weather(owner, "rise", 3000);
      expect(await suppressed(owner)).toBe("rise/beacon.rain-rise/disabled");
      expect((await owner.submit(ruleControl(owner, "disable-all", "DisableRule"))).status).toBe(
        200,
      );
      expect(
        (await owner.submit(ruleControl(owner, "enable-rise", "EnableRule", "beacon.rain-rise")))
          .status,
      ).toBe(200);
      expect(
        await owner.sql(`SELECT principal_id || '/' || (payload->>'ruleId') || '/' || (payload->>'enabled')
                          FROM clockgrove.events
                         WHERE command_id = 'enable-rise' AND event_type = 'RuleControlChanged'`),
      ).toBe("principal-runtime/beacon.rain-rise/true");
      await weather(owner, "all", 4000);
      expect(await suppressed(owner)).toBe(
        "all/beacon.rain-fall/disabled all/beacon.rain-rise/disabled rise/beacon.rain-rise/disabled",
      );
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.rule_firings WHERE command_id IS NOT NULL",
        ),
      ).toBe("0");
      expect((await owner.submit(ruleControl(owner, "enable-all", "EnableRule"))).status).toBe(200);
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

it.skipIf(!parent)("checks an eventless continuation against a sibling rule change", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference+rule-cutoff", {
    testNamePattern: "retains the first event cutoff",
  }),
);

it.skipIf(parent)("retains the first event cutoff through an eventless continuation", async () => {
  await withNativeWorldOwner(async (owner) => {
    const { tenantId, worldId, timelineId, spaceId } = owner.scope;
    const partitionFor = (space: string) =>
      decodeOpaqueId(`${owner.world.birth.world.partitionId}:${space}`, "PartitionId");
    const siblingSpace = owner.world.birth.spaces.find(
      (space) => space.spaceId !== spaceId,
    )!.spaceId;
    const partitionId = partitionFor(spaceId);
    const scope = {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      worldId: decodeOpaqueId(worldId, "WorldId"),
      timelineId: decodeOpaqueId(timelineId, "TimelineId"),
      partitionId,
    };
    const sibling = encodePartitionState({
      state: { ...owner.world.birth.state, partitionId: partitionFor(siblingSpace) },
      randomState: owner.world.birth.randomState,
      schedules: [],
    });
    await owner.withSqlClient((client) =>
      client.query(
        `INSERT INTO clockgrove.partition_states (tenant_id,world_id,timeline_id,partition_id,space_id,
       revision,covered_head_sequence,simulation_time,document_version,document,document_hash,state_hash)
       SELECT tenant_id,world_id,timeline_id,partition_id,space_id,$2,0,$3,$4,$5::jsonb,$6,$7
       FROM clockgrove.timeline_partitions WHERE space_id=$1`,
        [
          siblingSpace,
          String(sibling.revision),
          String(sibling.simulationTime),
          sibling.documentVersion,
          JSON.stringify(sibling.document),
          sibling.documentHash,
          sibling.stateHash,
        ],
      ),
    );
    await owner.sql(replaceStoredState(partitionFor(siblingSpace), sibling));
    await owner.sql(`INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,
      membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,'${siblingSpace}',principal_id,membership_id || '-cutoff',
      persona_id,roles,ARRAY['runtime:world-operate'],privacy_ceiling,committed_at
      FROM clockgrove.world_memberships WHERE space_id='${spaceId}';
      UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-operate') WHERE space_id='${spaceId}'`);
    const rule = "fixture.on-choice";
    const primary = `WHERE partition_id='${partitionId}'`;
    const held = async () => {
      const raw = await owner.sql(
        `SELECT carry->'held' FROM clockgrove.rule_pass_cursors ${primary}`,
      );
      return plainValue(decodeCanonicalNode(JSON.parse(raw))) as {
        nextCommandId: string;
        cutoffPartitionSequence?: bigint;
        journalPosition?: bigint;
      };
    };
    const resume = async () =>
      expect((await owner.request("/resume", owner.scope)).status).toBe(200);
    // Observe the controls the production pass actually read, including on iterations with no firing.
    const pass = async () => {
      const partitionSequence = BigInt(
        await owner.sql(`SELECT head_sequence FROM clockgrove.timeline_partitions ${primary}`),
      );
      const calls = vi.spyOn(PostgreSqlRuleFiringStore.prototype, "controlsAt");
      try {
        await owner.withSqlClient(async (client) => {
          const artifacts = new PostgreSqlArtifactStore(client);
          const sink = { submit: vi.fn().mockRejectedValue(new Error("unexpected rule command")) };
          while (
            (
              await recordCommittedRuleFirings(
                client,
                artifacts,
                { scope, partitionSequence },
                sink,
              )
            ).continue
          ) {}
        });
        return Promise.all(calls.mock.results.map((call) => call.value));
      } finally {
        calls.mockRestore();
      }
    };
    const at = BigInt(
      await owner.sql(
        "SELECT min(due_at) FROM clockgrove.partition_schedules WHERE kind='world.decision'",
      ),
    );
    const origin = advanceCommand(owner.world, "cutoff-advance", at + 1000n, null, {
      maxInputs: 1,
      maxEvents: 256,
    });
    expect((await owner.submit(origin)).status).toBe(200);
    await pass();
    for (let chunk = 0; chunk < 2; chunk++) {
      await resume();
      await pass();
    }
    const before = await held();
    const trigger = "trusted:continue:cutoff-advance:2";
    const anchor = async (column: "journal_position" | "partition_sequence") =>
      BigInt(
        await owner.sql(
          `SELECT min(${column}) FROM clockgrove.events WHERE command_id='${trigger}'`,
        ),
      );
    expect(before.cutoffPartitionSequence).toBe(await anchor("partition_sequence"));
    const change = async (id: string, type: string, space: string, ruleId?: string) => {
      const command = ruleControl(owner, id, type, ruleId);
      expect((await owner.submit(command, { spaceId: space })).status).toBe(200);
    };
    await change("sibling-disables", "DisableRule", siblingSpace, rule);
    await change("primary-enables-world", "EnableRule", spaceId);
    await pass();
    const covered = BigInt(
      await owner.sql(`SELECT covered_sequence FROM clockgrove.rule_pass_cursors ${primary}`),
    );
    expect(covered).toBeGreaterThan(before.cutoffPartitionSequence!);
    const empty = async (id: string) => {
      await owner.replace(true);
      await resume();
      expect(
        await owner.sql(
          `SELECT result->'value'->>'eventCount' FROM clockgrove.command_receipts WHERE command_id='${id}'`,
        ),
      ).toBe("0");
      expect(await pass()).toEqual([[]]);
    };
    await empty(before.nextCommandId);
    const { cutoffPartitionSequence, ...transition } = await held();
    expect(cutoffPartitionSequence).toBe(before.cutoffPartitionSequence);
    // A previously persisted continuation stores a global position for this same first event.
    const journalPosition = await anchor("journal_position");
    const legacy = encodeCanonicalNode({ ...transition, journalPosition });
    await owner.withSqlClient((client) =>
      client.query(
        `UPDATE clockgrove.rule_pass_cursors
      SET carry=jsonb_set(carry,'{held}',$1::jsonb) WHERE partition_id=$2`,
        [JSON.stringify(legacy), partitionId],
      ),
    );
    await empty(transition.nextCommandId);
    expect(await held()).toMatchObject({ journalPosition });
    await resume();
    const fresh = (await pass()).flat();
    expect(fresh).toContainEqual({ ruleId: rule, enabled: false });
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.rule_firings WHERE rule_id='${rule}' AND reason='disabled'`,
      ),
    ).not.toBe("0");
  });
});
