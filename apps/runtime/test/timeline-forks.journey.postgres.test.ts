// test-tier: 2
// test-seconds: 24
// test-claim: Forks the fixture world: derives the same manifest and hash from the same live state,
//   and leaves live unchanged
// test-reason: Nightly: a stack claim over tier 1 room; tier 1 (10 min serial) cannot hold it
//   beside the real-stack journeys.

import { branchTimelineId } from "@clockgrove/application";
import {
  decodeEntitySelection,
  decodeLivingScene,
  decodeOpaqueId,
  decodePrivacyCeiling,
} from "@clockgrove/contracts";
import { canonicalBytes, restoreNamedRandomState, sha256Hex } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlCognitiveJournal,
  PostgreSqlPerceptionStore,
  PostgreSqlTimelineForks,
  readTimelineLearnedCognition,
} from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
import { readWorldMcpTool } from "../src/world-mcp-reads.js";
import { advanceCommand, connect } from "./world-fixture.js";
import {
  fixtureForkAuthor,
  fixtureForkRequest,
  forkAsFixtureMember as fork,
} from "./world-owner/fork.js";
import {
  inspectNativeWorldOwner,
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
        // A fork reads and returns cognition, so its author's ceiling holds private_cognition.
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
            SET privacy_ceiling = jsonb_set(privacy_ceiling, '{allowedCategories}',
                  (privacy_ceiling->'allowedCategories') || '["private_cognition"]'::jsonb)
          WHERE NOT (privacy_ceiling->'allowedCategories') ? 'private_cognition'`,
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
    await owner.sql(
      `SELECT revision::text FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
    ),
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

/**
 * Compares the manifest's members with reads that do not go through the fork: the database as the
 * administrator (no row-level security) and the world owner's own hydrated state. Live is unchanged
 * since the fork, so these reads are the cut.
 */
async function matchesLive(
  owner: NativeWorldOwner,
  manifest: Awaited<ReturnType<typeof fork>>["manifest"],
  json: (query: string) => Promise<unknown>,
) {
  const timeline = owner.scope.timelineId;
  expect(manifest.beliefRevisions).toEqual(
    await json(`SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id, 'beliefs', beliefs)
                    ORDER BY actor_id COLLATE "C"), '[]')
                  FROM (SELECT actor_id, jsonb_agg(jsonb_build_object('beliefId', belief_id,
                          'revision', revision::text) ORDER BY belief_id COLLATE "C") AS beliefs
                          FROM clockgrove.actor_beliefs WHERE timeline_id = '${timeline}'
                         GROUP BY actor_id) AS actor`),
  );
  expect(manifest.beliefRevisions.length).toBeGreaterThan(0);
  const heads = manifest.partitionHeads.map((head) => head.partitionId);
  expect(heads).toEqual(
    await json(`SELECT jsonb_agg(partition_id ORDER BY partition_id COLLATE "C")
                  FROM clockgrove.partition_states WHERE timeline_id = '${timeline}'`),
  );
  const cursors = (await json(
    `SELECT coalesce(jsonb_object_agg(partition_id, covered_sequence::text), '{}')
       FROM clockgrove.perception_cursors WHERE timeline_id = '${timeline}'`,
  )) as Record<string, string>;
  expect(manifest.perceptionCursors).toEqual(
    heads.map((partitionId) => ({ partitionId, coveredSequence: cursors[partitionId] ?? null })),
  );
  expect(manifest.perceptionCursors.some((cursor) => cursor.coveredSequence !== null)).toBe(true);
  expect(manifest.pack).toEqual(
    await json(`SELECT jsonb_build_object('packId', pack_id, 'packVersion', pack_version,
                  'contentHash', content_hash) FROM clockgrove_birth.pack_installations`),
  );
  expect(manifest.policyVersions.clockPolicies).toEqual(
    heads.map((partitionId) => ({ partitionId, version: "0", policy: expect.any(Array) })),
  );
  expect(manifest.policyVersions.compatibility).not.toEqual({});
  // The world owner's hydrated state, not the fork's read, gives random state and schedules.
  const { partition } = await inspectNativeWorldOwner(owner);
  const random = restoreNamedRandomState(partition.document.randomState);
  expect(manifest.randomState.find((item) => item.partitionId === partition.partitionId)).toEqual({
    partitionId: partition.partitionId,
    streams: Object.values(random)
      .sort((left, right) => (left.name < right.name ? -1 : 1))
      .map((stream) => ({
        name: stream.name,
        algorithm: stream.algorithm.algorithm,
        algorithmVersion: stream.algorithm.version.toString(),
        state: stream.state.map((word) => word.toString()),
        draws: stream.draws.toString(),
      })),
  });
  expect(manifest.scheduleHashes).toContainEqual({
    partitionId: partition.partitionId,
    schedulesHash: sha256Hex(canonicalBytes(partition.document.schedules)),
    branchSchedulesHash: sha256Hex(
      canonicalBytes(
        partition.document.schedules.map((item) => ({
          ...item,
          timelineId: manifest.branchTimelineId,
        })),
      ),
    ),
    origins: await json(
      `SELECT coalesce(jsonb_agg(jsonb_build_object('scheduleId', schedule_id,
           'idempotencyKey', idempotency_key, 'commandId', scheduled_by_command_id)
           ORDER BY schedule_id COLLATE "C"), '[]')
         FROM clockgrove.partition_schedules
        WHERE timeline_id = '${timeline}' AND partition_id = '${partition.partitionId}' AND status = 'pending'`,
    ),
  });
  // One base snapshot per head, each a stored snapshot of that head's committed state.
  expect(
    manifest.baseSnapshots.map(
      ({ partitionId, snapshotId, artifactId, coveredPartitionSequence, stateHash }) => ({
        partitionId,
        snapshotId,
        artifactId,
        coveredPartitionSequence,
        stateHash,
      }),
    ),
  ).toEqual(
    await json(`SELECT jsonb_agg(jsonb_build_object('partitionId', snapshot.partition_id,
                    'snapshotId', snapshot.snapshot_id, 'artifactId', snapshot.artifact_id,
                    'coveredPartitionSequence', snapshot.covered_partition_sequence::text,
                    'stateHash', snapshot.state_hash) ORDER BY snapshot.partition_id COLLATE "C")
                  FROM clockgrove.snapshots AS snapshot
                  JOIN clockgrove.partition_states AS state USING (tenant_id, world_id, timeline_id, partition_id)
                 WHERE snapshot.timeline_id = '${timeline}'
                   AND snapshot.covered_partition_sequence = state.covered_head_sequence
                   AND snapshot.state_hash = state.state_hash`),
  );
}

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
        await walk(owner, "d1", "fixture.keeper", 9_000n);
        await walk(owner, "d2", "fixture.companion", 9_500n);
        await settle(owner);
        // One held belief, so the manifest's belief revisions are not trivially empty.
        await owner.sql(
          `INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id,
             revision, revision_event_id, confidence, status, payload, principal_id)
           SELECT tenant_id, world_id, timeline_id, actor_id, 'belief-fork', 3, event_id, 7500, 'active',
                  '{"beliefId":"belief-fork"}'::jsonb, principal_id
             FROM clockgrove.cognitive_events ORDER BY actor_id, actor_sequence LIMIT 1`,
        );
        const before = await live();
        const forked = await fork(owner, "fork-determinism");
        expect(await live()).toBe(before);
        expect(forked.manifestHash).toBe(sha256Hex(canonicalBytes(forked.manifest)));
        expect(forked.manifest.cognitiveHeads.length).toBeGreaterThan(0);
        await owner.withSqlClient(async (client) => {
          await matchesLive(owner, forked.manifest, async (query) => {
            const { rows } = await client.query(`SELECT (${query}) AS expected`);
            const [row] = rows as { expected: unknown }[];
            return row?.expected;
          });
        });
        return owner.sql(
          "SELECT manifest::text || ' ' || manifest_hash FROM clockgrove.fork_manifests WHERE fork_request_id = 'fork-determinism'",
        );
      };
      const first = await run();
      expect(first).toMatch(/ [0-9a-f]{64}$/u);
      await owner.reset();
      expect(await run()).toBe(first);
    });
  },
  240_000,
);

fixtureIt(
  "inherits the pinned cognitive prefix and cursor without copying live rows",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.reset();
      await walk(owner, "inherit-before", "fixture.keeper", 9_000n);
      await settle(owner);
      const beliefRows = () =>
        owner.sql(`SELECT coalesce(json_agg(payload ORDER BY actor_sequence), '[]')
        FROM clockgrove.cognitive_events WHERE actor_id = 'fixture.keeper' AND event_type = 'BeliefRevised'`);
      // Same fixture bound as the meal proof in perceptions.journey.postgres.test.ts.
      let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      for (let step = 0; (await beliefRows()) === "[]" && step < 40; step += 1) {
        at += 43_200_000n;
        expect(
          (await owner.submit(advanceCommand(owner.world, `inherit-meal-${step}`, at, null)))
            .status,
        ).toBe(200);
        await settle(owner);
      }
      const beliefs = JSON.parse(
        await beliefRows(),
      ) as import("@clockgrove/contracts").BeliefRevisedPayload[];
      expect(beliefs.length).toBeGreaterThan(0);
      const expectedEpisodes = JSON.parse(
        await owner.sql(`SELECT coalesce(json_agg(payload ORDER BY event_id), '[]')
        FROM clockgrove.cognitive_events WHERE actor_id = 'fixture.keeper' AND event_type = 'EpisodeRecorded'
        AND schema_version = 2 AND payload->'provenance'->>'epistemic' = 'direct'
        AND payload->>'label' = 'direct' AND payload->'provenance'->>'ownerActorId' = 'fixture.keeper'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(payload->'participants') other(id)
          WHERE other.id <> 'fixture.keeper')`),
      );
      await owner.sql(`INSERT INTO clockgrove.undo_lines(tenant_id, world_id, timeline_id)
        SELECT DISTINCT tenant_id,world_id,timeline_id FROM clockgrove.cognitive_events
        ON CONFLICT DO NOTHING`);
      const forked = await fork(owner, "inherit-cognition");
      const actorId = "fixture.keeper";
      const head = forked.manifest.cognitiveHeads.find((item) => item.actorId === actorId);
      expect(head).toBeDefined();
      const client = connect(owner.fixture.environment);
      const authorization = {
        tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
        principalId: decodeOpaqueId(`system:world:${owner.scope.worldId}`, "PrincipalId"),
        privacyCeiling: decodePrivacyCeiling({
          version: 1,
          allowedCategories: ["private_cognition"],
        }),
      };
      const branch = { ...owner.scope, timelineId: forked.branchTimelineId };
      try {
        const journal = new PostgreSqlCognitiveJournal(client);
        const inherited = await journal.readActor(authorization, branch, actorId, { limit: 2000 });
        expect(inherited.at(-1)?.eventId).toBe(head?.eventId);
        expect(inherited.at(-1)?.actorSequence).toBe(BigInt(head?.actorSequence ?? "0"));
        expect(inherited.some((event) => event.type === "PerceptionRecorded")).toBe(true);
        await walk(owner, "inherit-after", "fixture.keeper", 9_500n);
        await settle(owner);
        for (
          let step = 0;
          JSON.parse(await beliefRows()).length === beliefs.length && step < 40;
          step += 1
        ) {
          at += 43_200_000n;
          expect(
            (await owner.submit(advanceCommand(owner.world, `inherit-live-meal-${step}`, at, null)))
              .status,
          ).toBe(200);
          await settle(owner);
        }
        expect(JSON.parse(await beliefRows()).length).toBeGreaterThan(beliefs.length);

        expect(await journal.readActor(authorization, branch, actorId, { limit: 2000 })).toEqual(
          inherited,
        );
        const live = await journal.readActor(authorization, owner.scope, actorId, { limit: 2000 });
        expect(live.length).toBeGreaterThan(inherited.length);
        expect(
          await journal.readActor(authorization, branch, actorId, {
            afterSequence: BigInt(head?.actorSequence ?? "0"),
            limit: 2000,
          }),
        ).toEqual([]);
        const store = new PostgreSqlPerceptionStore(client);
        const partitionId = forked.manifest.perceptionCursors[0]?.partitionId;
        if (partitionId === undefined) throw new Error("fixture cursor missing");
        const history = await store.beliefHistory(
          authorization,
          { ...branch, partitionId },
          [...new Set(beliefs.map((belief) => belief.beliefId))].map((beliefId) => ({
            actorId,
            beliefId,
          })),
        );
        expect(history.map((row) => row.payload)).toEqual(
          beliefs
            .filter(
              (belief, index) =>
                beliefs.findLastIndex((other) => other.beliefId === belief.beliefId) === index,
            )
            .sort((a, b) => a.beliefId.localeCompare(b.beliefId)),
        );
        expect(history.every((row) => row.timelineId === owner.scope.timelineId)).toBe(true);
        const learned = await readTimelineLearnedCognition(
          client,
          authorization,
          {
            tenantId: authorization.tenantId,
            worldId: decodeOpaqueId(branch.worldId, "WorldId"),
            timelineId: decodeOpaqueId(branch.timelineId, "TimelineId"),
          },
          [actorId],
        );
        if (learned === "malformed-row") throw new Error("malformed fixture cognition");
        expect(learned.episodes).toEqual(expectedEpisodes);
        expect(learned.beliefs).toEqual(
          beliefs
            .filter(
              (belief, index) =>
                beliefs.findLastIndex((other) => other.beliefId === belief.beliefId) === index,
            )
            .filter((belief) =>
              ["active", "weakened", "consolidated", "contradicted"].includes(belief.status),
            )
            .sort((a, b) => b.confidence - a.confidence || a.beliefId.localeCompare(b.beliefId)),
        );
        const liveLearned = await readTimelineLearnedCognition(
          client,
          authorization,
          {
            tenantId: authorization.tenantId,
            worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
            timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
          },
          [actorId],
        );
        expect(liveLearned).not.toEqual(learned);

        for (const cursor of forked.manifest.perceptionCursors) {
          expect(
            await store.cursor(authorization, { ...branch, partitionId: cursor.partitionId }),
          ).toBe(cursor.coveredSequence === null ? undefined : BigInt(cursor.coveredSequence));
        }
        expect(
          await owner.sql(`SELECT count(*) FROM clockgrove.cognitive_events
          WHERE timeline_id = '${forked.branchTimelineId}'`),
        ).toBe("0");
        expect(
          await owner.sql(`SELECT count(*) FROM clockgrove.perception_cursors
          WHERE timeline_id = '${forked.branchTimelineId}'`),
        ).toBe("0");
        // Reproduce the transfer performed by take_back without undoing the
        // entire fixture. Neither the live stream nor its later rows can supply this head.
        await owner.sql(`SET session_replication_role = replica;
          WITH gone AS (DELETE FROM clockgrove.cognitive_events WHERE event_id='${head?.eventId}' RETURNING *)
          INSERT INTO clockgrove.taken_back_rows(tenant_id,world_id,timeline_id,store,held,line)
            SELECT tenant_id,world_id,timeline_id,'cognitive_events',to_jsonb(gone),0 FROM gone`);
        expect(await journal.readActor(authorization, branch, actorId, { limit: 2000 })).toEqual(
          inherited,
        );
        expect(
          await journal.readActor(
            {
              ...authorization,
              privacyCeiling: decodePrivacyCeiling({
                version: 1,
                allowedCategories: ["public_scene"],
              }),
            },
            branch,
            actorId,
            { limit: 2000 },
          ),
        ).toEqual([]);
      } finally {
        await client.close();
      }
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
             FROM clockgrove.journal_events AS e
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
  "admits a first physical branch write only from the participant and grant captured at the cut",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      // Earlier journey steps deliberately skip rule passes while racing the fork barrier.
      // This writable-cut case starts from the provisioned world with no pending transitions.
      await owner.reset();
      const changeGrant = (expression: string) =>
        owner.sql(
          `UPDATE clockgrove.world_memberships SET grants = ${expression}
         WHERE principal_id = 'principal-runtime' AND timeline_id = '${owner.scope.timelineId}'`,
        );
      await changeGrant(
        "array_remove(array_remove(grants, 'runtime:world-observe'), 'runtime:world-command')",
      );
      const denied = await fork(owner, "fork-before-grant");
      await changeGrant("grants || ARRAY['runtime:world-observe', 'runtime:world-command']");
      await changeGrant("array_remove(grants, 'runtime:world-clock')");
      const allowed = await fork(owner, "fork-with-grant");
      const read = (timelineId: typeof allowed.branchTimelineId) =>
        owner.request("/v1/runtime/scene", { version: 1, ...owner.scope, timelineId });
      const partitions = (timelineId: typeof allowed.branchTimelineId) =>
        owner.sql(
          `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id='${timelineId}'`,
        );
      const cut = allowed.manifest.partitionHeads.find(
        (head) => head.spaceId === owner.scope.spaceId,
      );
      if (!cut) throw new Error("Fixture fork lacks a space head");
      expect((await read(denied.branchTimelineId)).status).toBe(403);
      const scene = await read(allowed.branchTimelineId);
      expect(scene.body).toMatchObject({
        timelineId: allowed.branchTimelineId,
        spaceId: owner.scope.spaceId,
        revision: cut.stateRevision,
        simulationTime: cut.simulationTime,
        privacyClass: "public_scene",
      });
      const scope = { version: 1, ...owner.scope, timelineId: allowed.branchTimelineId };
      expect((await owner.request("/v1/runtime/world-readiness", scope)).body).toEqual({
        version: 1,
        readiness: "ready",
      });
      const mcp = await readWorldMcpTool(
        owner,
        { name: "world_status", arguments: scope },
        await owner.token(),
      );
      expect(mcp).toMatchObject({
        ok: true,
        value: { timelineId: allowed.branchTimelineId, revision: cut.stateRevision },
      });
      await changeGrant("array_remove(grants, 'runtime:world-observe')");
      expect((await read(allowed.branchTimelineId)).status).toBe(403);
      await changeGrant("array_append(grants, 'runtime:world-observe')");
      expect(await partitions(allowed.branchTimelineId)).toBe("0");
      const move = (branch: typeof allowed, commandId: string) => {
        const { branchTimelineId: timelineId, manifest } = branch;
        const [head] = manifest.partitionHeads;
        if (!head) throw new Error("Fixture fork lacks a partition head");
        const command = advanceCommand(owner.world, commandId, 0n, BigInt(head.stateRevision));
        return owner.submit(
          {
            ...command,
            target: { ...command.target, timelineId },
            type: "movement.start",
            payload: {
              schemaVersion: 1,
              objectId: "fixture.keeper",
              destination: {
                kind: "pose",
                pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [9200n, 9200n] },
              },
              unitsPerSecond: 1000n,
            },
          },
          { timelineId },
        );
      };
      const deniedResponse = await move(denied, "denied-branch-walk");
      expect(deniedResponse.status).toBe(403);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.timeline_partitions
          WHERE timeline_id='${denied.branchTimelineId}'`),
      ).toBe("0");
      const liveHead = () =>
        owner.sql(
          `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE timeline_id='${owner.scope.timelineId}'`,
        );
      const before = await liveHead();
      await owner.sql(`CREATE FUNCTION clockgrove.interrupt_branch_hydration() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.timeline_id = '${allowed.branchTimelineId}' THEN RAISE EXCEPTION 'interrupted branch hydration'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER interrupt_branch_hydration BEFORE INSERT ON clockgrove.partition_states
          FOR EACH ROW EXECUTE FUNCTION clockgrove.interrupt_branch_hydration()`);
      expect(await move(allowed, "allowed-branch-walk")).toMatchObject({
        status: 500,
        body: { error: "world_command_failed" },
      });
      expect(await partitions(allowed.branchTimelineId)).toBe("0");
      expect(await liveHead()).toBe(before);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.events
        WHERE timeline_id='${allowed.branchTimelineId}'`),
      ).toBe("0");
      await owner.sql(
        "DROP TRIGGER interrupt_branch_hydration ON clockgrove.partition_states; DROP FUNCTION clockgrove.interrupt_branch_hydration()",
      );
      const result = await move(allowed, "allowed-branch-walk");
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(await move(allowed, "allowed-branch-walk")).toEqual(result);
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.events WHERE timeline_id='${allowed.branchTimelineId}' AND command_id='allowed-branch-walk'`,
        ),
      ).not.toBe("0");
      // A real overlay and a concrete membership do not widen the authority pinned at the cut.
      const branchId = allowed.branchTimelineId;
      await changeGrant("array_append(grants, 'runtime:world-clock')");
      await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,'${branchId}',space_id,principal_id,'later-branch-membership','later-branch-persona',
          roles,grants,privacy_ceiling,statement_timestamp() FROM clockgrove.world_memberships
        WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`);
      const control = advanceCommand(owner.world, "not-granted-at-cut", 0n, null);
      // submit serializes undefined as an absent outer timeline; the typed command still names its branch.
      expect(
        await owner.submit(
          { ...control, target: { ...control.target, timelineId: branchId } },
          { timelineId: undefined },
        ),
      ).toEqual({ status: 400, body: { error: "invalid_world_command" } });
      const deniedClock = await owner.submit(
        {
          ...control,
          target: { ...control.target, timelineId: branchId },
          type: "PauseWorld",
          payload: { schemaVersion: 1 },
        },
        { timelineId: branchId },
      );
      expect(deniedClock.status).toBe(403);
      await changeGrant("array_remove(grants, 'runtime:world-command')");
      expect((await move(allowed, "revoked-live-grant")).status).toBe(403);
      await changeGrant("array_append(grants, 'runtime:world-command')");
      await owner.sql(`UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
        WHERE timeline_id='${branchId}' AND principal_id='principal-runtime'`);
      expect((await move(allowed, "revoked-local-member")).status).toBe(403);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.events WHERE timeline_id='${branchId}'
        AND command_id IN ('not-granted-at-cut','revoked-live-grant','revoked-local-member')`),
      ).toBe("0");
      expect(await liveHead()).toBe(before);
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
          `timeline_id = '${branchTimelineId(fixtureForkRequest(owner, "fork-timeout"))}'`,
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
      const branch = `timeline_id = '${branchTimelineId(fixtureForkRequest(owner, id))}'`;
      for (const failAt of ["barrier", "snapshot", "manifest"] as const) {
        await expect(fork(owner, id, { failAt })).rejects.toThrow(/^fork failed/u);
        expect(await owner.sql(`SELECT count(*) FROM clockgrove.timelines WHERE ${branch}`)).toBe(
          "0",
        );
        expect(await receipt(owner, id)).toBe("");
      }
      await owner.reset();
      await owner.withSqlClient(async (client) => {
        const broken = new Proxy(client, {
          get(target, key) {
            if (key === "query")
              return (statement: string, values?: readonly unknown[]) => {
                if (
                  statement.includes("FROM clockgrove.partition_states AS state") &&
                  statement.includes("installation.content_hash")
                )
                  throw new Error("qualification partition read interrupted");
                return target.query(statement, values);
              };
            return Reflect.get(target, key);
          },
        });
        const forks = new PostgreSqlTimelineForks(broken, {
          artifacts: new PostgreSqlArtifactStore(broken),
        });
        await expect(
          forks.fork(fixtureForkAuthor(owner, id), fixtureForkRequest(owner, id)),
        ).rejects.toThrow("qualification partition read interrupted");
      });
      expect(await branches(owner, branch)).toBe("0");
      expect(await receipt(owner, id)).toBe("");
      await owner.sql(`CREATE FUNCTION clockgrove.qualify_snapshot_failure() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'qualification snapshot insert interrupted'; END $$;
        CREATE TRIGGER qualify_snapshot_failure BEFORE INSERT ON clockgrove.snapshots
        FOR EACH ROW EXECUTE FUNCTION clockgrove.qualify_snapshot_failure()`);
      try {
        await expect(fork(owner, id)).rejects.toMatchObject({ code: "P0001" });
        expect(await branches(owner, branch)).toBe("0");
        expect(await receipt(owner, id)).toBe("");
      } finally {
        await owner.sql(`DROP TRIGGER qualify_snapshot_failure ON clockgrove.snapshots;
          DROP FUNCTION clockgrove.qualify_snapshot_failure()`);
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

fixtureIt(
  "abandons the barrier at the bound the timeline policy declares, counting every wait from the first lock",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.reset();
      await walk(owner, "b1", "fixture.keeper", 9_000n);
      await settle(owner);
      const { clockPolicy } = (await inspectNativeWorldOwner(owner)).partition;
      if (clockPolicy === undefined) throw new Error("the fixture world has a clock policy");
      const setPolicy = (key: string, bound: Readonly<{ forkPauseBoundMs?: number }>) =>
        owner.submit({
          ...advanceCommand(owner.world, key, 0n, null),
          type: "SetClockPolicy",
          payload: {
            schemaVersion: 1,
            simulationMillisecondsPerWallMillisecond:
              clockPolicy.simulationMillisecondsPerWallMillisecond,
            catchUpCapMs: clockPolicy.catchUpCapMs,
            ...bound,
          },
        });
      const declaredBound = async () =>
        (await inspectNativeWorldOwner(owner)).partition.clockPolicy?.forkPauseBoundMs;
      expect((await setPolicy("fork-bound", { forkPauseBoundMs: 1_000 })).status).toBe(200);
      expect(await declaredBound()).toBe(1_000);
      // A bound outside 1 to 2,000 ms is refused; a later policy without the member keeps it.
      expect((await setPolicy("fork-bound-over", { forkPauseBoundMs: 2_001 })).status).toBe(400);
      expect((await setPolicy("fork-bound-kept", {})).status).toBe(200);
      expect(await declaredBound()).toBe(1_000);
      // The heads are free after 800 ms and the cursors 700 ms later: each wait is under the
      // bound, but together they hold live past it, so the barrier is abandoned at 1,000 ms.
      const elapsed = await owner.withSqlClient((heads) =>
        owner.withSqlClient(async (cursors) => {
          await heads.query("BEGIN");
          await heads.query(
            "SELECT partition_id FROM clockgrove.timeline_partitions WHERE timeline_id = $1 FOR UPDATE",
            [owner.scope.timelineId],
          );
          await cursors.query("BEGIN");
          await cursors.query(
            "SELECT partition_id FROM clockgrove.perception_cursors WHERE timeline_id = $1 FOR UPDATE",
            [owner.scope.timelineId],
          );
          const release = async (client: typeof heads, ms: number) => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            await client.query("ROLLBACK");
          };
          const outcome = fork(owner, "fork-deadline").then(
            () => "forked",
            (error: unknown) => error,
          );
          const finished = outcome.then(() => performance.now());
          // The declared pause starts at the head lock request, after authorization and preparation.
          const started = await vi.waitFor(
            async () => {
              const { rows } = await heads.query(
                `SELECT extract(epoch FROM clock_timestamp() - waitstart) * 1000 AS elapsed
                 FROM pg_locks WHERE NOT granted AND waitstart IS NOT NULL
                  AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
              );
              const wait = rows[0] as { elapsed: string } | undefined;
              if (!wait) throw new Error("waiting for the fork to request the locked head");
              return performance.now() - Number(wait.elapsed);
            },
            { interval: 10, timeout: 2_000 },
          );
          const sinceHead = performance.now() - started;
          await Promise.all([release(heads, 800 - sinceHead), release(cursors, 1_500 - sinceHead)]);
          expect(await outcome).toMatchObject(refused("fork_barrier_timeout"));
          return (await finished) - started;
        }),
      );
      expect(elapsed).toBeGreaterThanOrEqual(950);
      expect(elapsed).toBeLessThan(1_450);
      expect(await receipt(owner, "fork-deadline")).toBe("rejected/fork_barrier_timeout");
      expect(
        await branches(
          owner,
          `timeline_id = '${branchTimelineId(fixtureForkRequest(owner, "fork-deadline"))}'`,
        ),
      ).toBe("0");
      // Uncontended, the fork completes under the declared bound.
      await fork(owner, "fork-declared");
      expect(
        await owner.sql(
          "SELECT barrier_pause_ms <= 1000 FROM clockgrove.fork_manifests WHERE fork_request_id = 'fork-declared'",
        ),
      ).toBe("t");
      // A ceiling without private_cognition never forks, and records nothing.
      await expect(
        fork(owner, "fork-ceiling", { ceiling: ["public_scene"] }),
      ).rejects.toMatchObject({
        name: "AuthorizationRefusedError",
      });
      expect(await receipt(owner, "fork-ceiling")).toBe("");
    });
  },
  240_000,
);

fixtureIt(
  "keeps the inherited persona inventory independent on live and the fork",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await owner.reset();
        const live = decodeOpaqueId(owner.world.birth.world.timelineId, "TimelineId");
        const inventory = "fork-persona-inventory";
        const item = "fork-inventory-item";
        const anchor = owner.world.birth.state.entities.find(
          (entity) => entity.spaceId === owner.scope.spaceId,
        );
        if (!anchor) throw new Error("the fixture needs a placed object");
        const submit = async (
          timelineId: typeof live,
          key: string,
          type: string,
          payload: object,
        ) => {
          const scene = await owner.request("/v1/runtime/scene", {
            version: 1,
            ...owner.scope,
            timelineId,
          });
          expect(scene.status, JSON.stringify(scene.body)).toBe(200);
          const command = advanceCommand(
            owner.world,
            key,
            0n,
            BigInt(decodeLivingScene(scene.body).revision),
          );
          const response = await owner.submit(
            {
              ...command,
              target: { ...command.target, timelineId },
              type,
              payload: { schemaVersion: 1, ...payload },
            },
            { timelineId },
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
        };
        const inventoryHistory = async (timelineId: typeof live) => {
          const response = await owner.request("/v1/runtime/entity", {
            version: 1,
            ...owner.scope,
            timelineId,
            objectId: inventory,
          });
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          const selected = decodeEntitySelection(response.body);
          expect(selected.timelineId).toBe(timelineId);
          return selected.history.actions
            .filter((action) => action.type.startsWith("containment."))
            .map((action) => [action.type, action.commandId]);
        };
        for (const [objectId, kind] of [
          [inventory, "persona-inventory"],
          [item, "object"],
        ] as const) {
          await submit(live, `create-${objectId}`, "object.create", {
            object: {
              objectId,
              archetypeId: anchor.archetypeId,
              spatial: { spaceId: anchor.spaceId, pose: anchor.pose },
              containment: { kind, capacity: 1 },
            },
          });
        }
        const contents = { containerId: inventory, objectId: item };
        await submit(live, "put-before-inventory-fork", "containment.put", contents);
        const inherited = [["containment.put", "put-before-inventory-fork"]];
        expect(await inventoryHistory(live)).toEqual(inherited);
        expect(
          (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null))
            .status,
        ).toBe(200);
        const { branchTimelineId: branch } = await fork(owner, "fork-persona-inventory");
        expect(await inventoryHistory(branch)).toEqual(inherited);

        await submit(branch, "branch-inventory-remove", "containment.remove", contents);
        const removedOnBranch = [["containment.removed", "branch-inventory-remove"], ...inherited];
        expect(await inventoryHistory(branch)).toEqual(removedOnBranch);
        expect(await inventoryHistory(live)).toEqual(inherited);

        // Removal requires the named current container. Both timelines can remove the inherited item once.
        await submit(live, "live-inventory-remove", "containment.remove", contents);
        expect(await inventoryHistory(live)).toEqual([
          ["containment.removed", "live-inventory-remove"],
          ...inherited,
        ]);
        expect(await inventoryHistory(branch)).toEqual(removedOnBranch);

        await owner.sql(`INSERT INTO clockgrove.worlds (tenant_id,world_id,lifecycle_status)
      VALUES ('${owner.scope.tenantId}','inventory-other-world','ready')`);
        const otherWorld = await owner.request("/v1/runtime/entity", {
          version: 1,
          ...owner.scope,
          worldId: "inventory-other-world",
          timelineId: branch,
          objectId: inventory,
        });
        expect(otherWorld).toMatchObject({ status: 403, body: { error: "authorization_refused" } });
      },
      { ruleExecution: "off" },
    );
  },
  120_000,
);
