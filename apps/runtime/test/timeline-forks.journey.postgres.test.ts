import { branchTimelineId, decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  type ForkFailurePoint,
  PostgreSqlArtifactStore,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, connect } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Issue 527: forking a live world records a consistent physical and cognitive cut.
const FILE = "apps/runtime/test/timeline-forks.journey.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
const fixtureIt = it.skipIf(parent);

it.skipIf(!parent)(
  "forks the fixture world",
  () =>
    runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      timeoutMs: 480_000,
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
            SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe', 'runtime:world-command', 'runtime:world-author']))`,
        );
      },
    }),
  540_000,
);

const settle = (owner: NativeWorldOwner) =>
  owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);

/** A movement.start command at the current revision; the movement completes inside it. */
async function walk(owner: NativeWorldOwner, key: string, objectId: string, at: bigint) {
  const revision = BigInt(
    await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
  );
  const response = await owner.submit({
    ...advanceCommand(owner.world, key, 0n, revision),
    type: "movement.start",
    payload: {
      schemaVersion: 1,
      objectId,
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [at, at] },
      },
      unitsPerSecond: 1000n,
    },
  });
  expect(response.status).toBe(200);
}

const request = (owner: NativeWorldOwner, forkRequestId: string) =>
  decodeForkRequest({
    version: 1,
    forkRequestId,
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
  });

/** Forks as a world member holding runtime:world-author, on a runtime connection of its own. */
async function fork(owner: NativeWorldOwner, forkRequestId: string, failAt?: ForkFailurePoint) {
  const member = JSON.parse(
    await owner.sql(
      `SELECT row_to_json(m) FROM (SELECT principal_id, membership_id, roles, grants, privacy_ceiling
         FROM clockgrove.world_memberships
        WHERE world_id = '${owner.scope.worldId}' AND revoked_at IS NULL
          AND 'runtime:world-author' = ANY(grants) ORDER BY principal_id LIMIT 1) m`,
    ),
  );
  const context = constructTrustedExecutionContext({
    version: 1,
    tenantId: owner.scope.tenantId,
    principalId: member.principal_id,
    worldMembershipId: member.membership_id,
    worldId: owner.scope.worldId,
    timelineId: owner.scope.timelineId,
    roles: member.roles,
    grants: member.grants,
    privacyCeiling: member.privacy_ceiling,
    correlationId: forkRequestId,
    requestId: forkRequestId,
    codeVersion: "test",
    protocolVersion: 1,
  });
  const client = connect(owner.fixture.environment);
  try {
    const forks = new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    });
    return await forks.fork(context, request(owner, forkRequestId), failAt ? { failAt } : {});
  } finally {
    await client.close();
  }
}

const refused = (code: string) => ({ name: "ForkRefusedError", code });
const receipt = (owner: NativeWorldOwner, forkRequestId: string) =>
  owner.sql(
    `SELECT coalesce(string_agg(receipt.status || '/' || coalesce(decision.reason_code, decision.outcome), ' '), '')
       FROM clockgrove.command_receipts AS receipt
       LEFT JOIN clockgrove.authority_decisions AS decision USING (tenant_id, authority_decision_id)
      WHERE receipt.command_id = 'trusted:fork:${forkRequestId}'`,
  );
const branches = (owner: NativeWorldOwner, where = "true") =>
  owner.sql(
    `SELECT count(*) FROM clockgrove.timelines WHERE kind = 'branch' AND state <> 'archived' AND ${where}`,
  );

fixtureIt(
  "derives the same manifest and hash from the same live state, and leaves live unchanged",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const live = () =>
        owner.sql(
          `SELECT (SELECT count(*) || '/' || md5(string_agg(event_id || ':' || payload_hash, ',' ORDER BY journal_position)) FROM clockgrove.events)
             || '/' || (SELECT count(*) || '/' || md5(string_agg(event_id, ',' ORDER BY event_id)) FROM clockgrove.cognitive_events)`,
        );
      const run = async () => {
        await owner.reset();
        await walk(owner, "d1", "fixture.keeper", 9_000n);
        await walk(owner, "d2", "fixture.companion", 9_500n);
        await settle(owner);
        const before = await live();
        const forked = await fork(owner, "fork-determinism");
        expect(await live()).toBe(before);
        expect(forked.manifestHash).toBe(sha256Hex(canonicalBytes(forked.manifest)));
        expect(forked.manifest.cognitiveHeads.length).toBeGreaterThan(0);
        return owner.sql(
          "SELECT manifest::text || ' ' || manifest_hash FROM clockgrove.fork_manifests WHERE fork_request_id = 'fork-determinism'",
        );
      };
      const first = await run();
      expect(first).toMatch(/ [0-9a-f]{64}$/u);
      expect(await run()).toBe(first);
    });
  },
  240_000,
);

fixtureIt(
  "records a cut every live event and cognitive event agrees with, while walks and perception passes commit",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const walks = async () => {
        await walk(owner, "c1", "fixture.keeper", 9_200n);
        await walk(owner, "c2", "fixture.companion", 9_400n);
        await walk(owner, "c3", "fixture.dependent", 9_600n);
      };
      const [forked] = await Promise.all([fork(owner, "fork-cut"), walks()]);
      await settle(owner);
      const branch = forked.branchTimelineId;
      expect(
        await owner.sql(
          `SELECT timeline.kind || '/' || timeline.state || '/' || timeline.parent_timeline_id || '/'
                  || (manifest.barrier_pause_ms <= 2000) || '/' || manifest.manifest_hash
             FROM clockgrove.timelines AS timeline
             JOIN clockgrove.fork_manifests AS manifest ON manifest.branch_timeline_id = timeline.timeline_id
            WHERE timeline.timeline_id = '${branch}'`,
        ),
      ).toBe(`branch/active/${owner.scope.timelineId}/true/${forked.manifestHash}`);
      const cut = `FROM clockgrove.fork_manifests AS m WHERE m.branch_timeline_id = '${branch}'`;
      // Committed before the barrier (visible in its snapshot) exactly when at or before the head.
      expect(
        await owner.sql(
          `SELECT count(*) FILTER (WHERE pg_visible_in_snapshot(e.xmin::text::xid8, m.barrier_snapshot)
                    IS DISTINCT FROM (e.partition_sequence <= (h->>'headSequence')::bigint)) || '/' || (count(*) > 0)
             FROM clockgrove.events AS e
             JOIN clockgrove.fork_manifests AS m ON m.branch_timeline_id = '${branch}'
             LEFT JOIN LATERAL jsonb_array_elements(m.manifest->'partitionHeads') AS h ON h->>'partitionId' = e.partition_id
            WHERE e.timeline_id = m.parent_timeline_id`,
        ),
      ).toBe("0/true");
      expect(
        await owner.sql(
          `SELECT count(*) FILTER (WHERE pg_visible_in_snapshot(c.xmin::text::xid8, m.barrier_snapshot)
                    IS DISTINCT FROM (c.actor_sequence <= coalesce((h->>'actorSequence')::bigint, 0))) || '/' || (count(*) > 0)
             FROM clockgrove.cognitive_events AS c
             JOIN clockgrove.fork_manifests AS m ON m.branch_timeline_id = '${branch}'
             LEFT JOIN LATERAL jsonb_array_elements(m.manifest->'cognitiveHeads') AS h ON h->>'actorId' = c.actor_id
            WHERE c.timeline_id = m.parent_timeline_id`,
        ),
      ).toBe("0/true");
      // Each cognitive head's causing command is wholly at or before its partition's head.
      expect(
        await owner.sql(
          `SELECT (SELECT count(*) FROM jsonb_array_elements(m.manifest->'cognitiveHeads')) > 0
                  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(m.manifest->'cognitiveHeads') AS h
                    JOIN clockgrove.events AS e ON e.command_id = h->>'commandId' AND e.timeline_id = m.parent_timeline_id
                    JOIN LATERAL jsonb_array_elements(m.manifest->'partitionHeads') AS p ON p->>'partitionId' = e.partition_id
                   WHERE e.partition_sequence > (p->>'headSequence')::bigint) ${cut}`,
        ),
      ).toBe("t");
      await walk(owner, "c4", "fixture.keeper", 9_800n);
    });
  },
  240_000,
);

fixtureIt(
  "refuses a fork whose barrier cannot take the heads within the bound, and live resumes",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.withSqlClient(async (holder) => {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT partition_id FROM clockgrove.timeline_partitions WHERE timeline_id = $1 FOR UPDATE",
          [owner.scope.timelineId],
        );
        const started = Date.now();
        await expect(fork(owner, "fork-timeout")).rejects.toMatchObject(
          refused("fork_barrier_timeout"),
        );
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
        await holder.query("ROLLBACK");
      });
      expect(
        await branches(
          owner,
          `timeline_id = '${branchTimelineId(request(owner, "fork-timeout"))}'`,
        ),
      ).toBe("0");
      await walk(owner, "t1", "fixture.keeper", 9_000n);
      await expect(fork(owner, "fork-timeout")).rejects.toMatchObject(
        refused("fork_barrier_timeout"),
      );
      expect(await receipt(owner, "fork-timeout")).toBe("rejected/fork_barrier_timeout");
    });
  },
  240_000,
);

fixtureIt(
  "leaves no branch when a fork fails at any step, and a retry gives one",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const id = "fork-faults";
      const branch = `timeline_id = '${branchTimelineId(request(owner, id))}'`;
      for (const failAt of ["barrier", "snapshot", "manifest"] as const) {
        await expect(fork(owner, id, failAt)).rejects.toThrow(/^fork failed/u);
        expect(await owner.sql(`SELECT count(*) FROM clockgrove.timelines WHERE ${branch}`)).toBe(
          "0",
        );
        expect(await receipt(owner, id)).toBe("");
      }
      const first = await fork(owner, id);
      const again = await fork(owner, id);
      expect([again.branchTimelineId, again.manifestHash]).toEqual([
        first.branchTimelineId,
        first.manifestHash,
      ]);
      expect(await branches(owner, branch)).toBe("1");
      expect(await receipt(owner, id)).toBe("committed/allow");
    });
  },
  240_000,
);

fixtureIt(
  "holds at most 8 branches per world, and refuses the next fork the same way on retry",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      for (let index = 0; Number(await branches(owner)) < 8; index += 1) {
        await fork(owner, `fork-limit-${index}`);
      }
      expect(await branches(owner)).toBe("8");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(fork(owner, "fork-limit-over")).rejects.toMatchObject(refused("branch_limit"));
      }
      expect(await receipt(owner, "fork-limit-over")).toBe("rejected/branch_limit");
      expect(await branches(owner)).toBe("8");
    });
  },
  240_000,
);
