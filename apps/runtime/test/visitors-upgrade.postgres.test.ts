// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: the release that made visitors world state writes a stored world the rows and hashes its
//   own commands wrote, whichever form of state hash it carried, and refuses a changed one; the
//   snapshots and timelines cut before it still give their visitors
import { readdirSync, readFileSync } from "node:fs";
import {
  compatibilityBeforeVisitors,
  decodeForkRequest,
  decodePartitionState,
  encodePartitionSnapshot,
  encodePartitionState,
  encodeSnapshotState,
  type ForkResult,
  forkManifestHash,
  legacyWorldStateHash,
  previousWorldStateHash,
  VISITOR_SENSE,
  worldStateHash,
} from "@clockgrove/application";
import { type ArtifactId, decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { WorldState } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlSnapshotStore,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { decodeStored, replaceStoredState, storedState } from "./stored-state.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const migrations = new URL("../../../db/migrations/", import.meta.url);
const release = readdirSync(migrations).find((name) =>
  name.endsWith("-hold-visitors-in-the-world.sql"),
)!;
const upgrade = readFileSync(new URL(release, migrations), "utf8");
const later = readdirSync(migrations)
  .filter((name) => /^\d{12}-/u.test(name) && name > release)
  .sort()
  .map((name) => readFileSync(new URL(name, migrations), "utf8"));

const DEFINITION =
  /^(?:DROP FUNCTION (?:IF EXISTS )?clockgrove\.(\w+)[^;]*;|CREATE (?:OR REPLACE )?FUNCTION clockgrove\.(\w+)\([\s\S]*?\bAS (\$\w*\$)[\s\S]*?\3[^;]*;)/gmu;
/** Each statement that drops or defines one of the database's own functions, and the one it names. */
const definitions = (sql: string) =>
  [...sql.matchAll(DEFINITION)].map(([statement, dropped, defined]) => ({
    statement,
    name: dropped ?? defined,
  }));

/** `upgrade` on a database that already has `after`: what those replace of its functions stays. */
function upgradeBefore(after: readonly string[]) {
  const replaced = new Set(definitions(upgrade).map(({ name }) => name));
  const again = after
    .flatMap(definitions)
    .filter(({ name }) => replaced.has(name))
    .map(({ statement }) => statement.replace(/^CREATE FUNCTION/u, "CREATE OR REPLACE FUNCTION"));
  return [upgrade, ...again].join("\n");
}

/** The state as the release before held it: nothing in it says what visitors did. */
function forgetVisitors({ visitors: _, ...state }: WorldState): WorldState {
  const entities = state.entities.map(
    ({ heldBy: _held, burning: _lit, light: _light, ...thing }) => thing,
  );
  return { ...state, entities };
}

it("gives a stored world the visitors its journal tells of", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, identity, target } = await visitorFixture(fixture, "dark");
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    const sense = (kind: string, target?: string) => ({
      action: { kind, ...(target && { target }) },
    });
    const carry = async (key: string, action: string | object) =>
      submit(key, action, BigInt(await sql("SELECT revision FROM clockgrove.partition_states")));
    await submit("join");
    await submit("leave", {}, null, identity, "visitor.leave");
    await submit("rejoin");
    await submit("hear", sense("listen"), null, identity, VISITOR_SENSE);
    await submit("light", sense("light", "beacon.hammer"), null, identity, VISITOR_SENSE);
    // Alice leaves for good, and their row is kept in no place.
    await submit("alice-join", undefined, null, alice);
    await submit("alice-north", "north", null, alice);
    await submit("alice-leave", {}, null, alice, "visitor.leave");
    await carry("take", { kind: "pickup", objectId: "beacon.hammer" });
    await carry("north", "north");
    await carry("south", "south");
    await carry("again", "north");
    await carry("glass", { kind: "drop", objectId: "beacon.hammer" });
    await carry("retake", { kind: "pickup", objectId: "beacon.hammer" });

    const columns = `jsonb_build_object('stored', ${storedState()}, 'documentHash', document_hash,
      'stateHash', state_hash)`;
    const read = async () =>
      JSON.parse(await sql(`SELECT ${columns} FROM clockgrove.partition_states`));
    const written = await read();
    const { state, randomState } = decodeStored(written.stored);
    expect(state.visitors).toMatchObject([
      { ...alice, moves: 1, spaceId: null, crossings: [{ exit: "north" }] },
      { ...identity, moves: 3, spaceId: "beacon.gallery" },
    ]);
    const partition = await sql("SELECT partition_id FROM clockgrove.partition_states");
    const before = forgetVisitors(state);
    const old = encodePartitionState({ state: before, schedules: [], randomState });
    expect(written.stateHash).toBe(worldStateHash(state));
    // The release that first stored visitors predates the movement counter, map observations and
    // what a lit source gives off.
    const kept = encodePartitionState({
      state: {
        ...state,
        visitors: state.visitors!.map(({ moves, places, ...body }) => body),
        entities: state.entities.map(({ light: _light, ...thing }) => thing),
      },
      schedules: [],
      randomState,
    });
    const apply = (after = later) =>
      psqlQuery(fixture.tools, fixture.environment, `BEGIN; ${upgradeBefore(after)} COMMIT;`, {
        viaStdin: true,
      });
    // What it replaces of the database's functions is what a new database has.
    const functions = () =>
      sql(`SELECT string_agg(pg_get_functiondef(p.oid), '' ORDER BY p.oid::regprocedure::text)
        FROM pg_proc AS p WHERE p.pronamespace='clockgrove'::regnamespace AND p.prokind='f'`);
    const declared = await functions();
    for (const stateHash of [
      old.stateHash,
      previousWorldStateHash(before),
      legacyWorldStateHash(before),
    ]) {
      await sql(replaceStoredState(partition, { ...old, stateHash }));
      await apply();
      expect(await read()).toEqual({
        stored: {
          document: kept.document,
          rows: kept.rows.map(({ table, key, value }) => [table, key, value]),
        },
        documentHash: kept.documentHash,
        stateHash: kept.stateHash,
      });
    }
    expect(await functions()).toBe(declared);
    // A later upgrade that replaces one of them is found, and what it made of it stays.
    const next = definitions(upgrade)
      .find(({ name }) => name === "review_visitor_speech")!
      .statement.replace("BEGIN", "BEGIN -- later");
    await sql(next);
    const replaced = await functions();
    expect(replaced).not.toBe(declared);
    await sql(replaceStoredState(partition, old));
    await apply([...later, `CREATE TABLE clockgrove.later();\n${next}`]);
    expect(await functions()).toBe(replaced);

    // Found after another thing, one whose ID is a word of the stored form is still found.
    await sql(`SET session_replication_role=replica;
      INSERT INTO clockgrove.events OVERRIDING SYSTEM VALUE
        SELECT (jsonb_populate_record(e, jsonb_build_object(
          'journal_position', (SELECT max(journal_position) + 1 FROM clockgrove.events),
          'event_id', 'find-string', 'stream_sequence', s.covered_head_sequence + 1,
          'partition_sequence', s.covered_head_sequence + 1, 'command_event_index', 99,
          'payload', jsonb_set(e.payload, '{objectId}', '"string"')))).*
        FROM clockgrove.events e, clockgrove.partition_states s
       WHERE e.event_type = 'visitor.sense' AND e.payload->>'kind' = 'discovered';
      UPDATE clockgrove.partition_states SET covered_head_sequence = covered_head_sequence + 1`);
    await sql(replaceStoredState(partition, old));
    await apply();
    expect(decodeStored((await read()).stored).state.visitors?.[1]?.discoveries).toEqual([
      "beacon.axe-01",
      "string",
    ]);

    const changed = { ...old, stateHash: "0".repeat(64) };
    await sql(replaceStoredState(partition, changed));
    await expect(apply()).rejects.toThrow(/does not match its hashes/u);
  });
});

it("keeps the visitors of timelines and snapshots cut before the upgrade", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, identity, target, route, authorization } = await visitorFixture(
      fixture,
      "dark",
    );
    const privacyCeiling = {
      version: 1,
      allowedCategories: ["public_scene", "private_cognition"],
    } as const;
    const grants = ["command", "observe", "author", "inspect"].map((one) => `runtime:world-${one}`);
    await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['${grants.join("','")}'],
      privacy_ceiling='${JSON.stringify(privacyCeiling)}' WHERE principal_id='reader'`);
    const sense = (action: object) => [{ action }, null, identity, VISITOR_SENSE] as const;
    await submit("join");
    await submit("hear", ...sense({ kind: "listen" }));
    await submit("light", ...sense({ kind: "light", target: "beacon.hammer" }));
    const taken = await submit("take", { kind: "pickup", objectId: "beacon.hammer" }, 0n);
    const cut = taken.events.at(-1)!.partitionSequence;
    const contextOn = (timelineId: string, ceiling: object = privacyCeiling) =>
      constructTrustedExecutionContext({
        version: 1,
        ...target,
        timelineId,
        spaceId: route.spaceId,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants,
        privacyCeiling: ceiling,
        correlationId: "upgrade",
        requestId: "upgrade",
        codeVersion: "test",
        protocolVersion: 1,
      });

    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const snapshots = new PostgreSqlSnapshotStore(client);
      const branches = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
      const owner = { submit: () => Promise.reject(new Error("unexpected rule command")) };
      for (let remaining = cut; remaining > 0n; remaining--) {
        const at = { scope: { ...target, ...route }, partitionSequence: cut };
        if (!(await recordCommittedRuleFirings(client, artifacts, at, owner, false)).continue)
          break;
      }
      const fork = (forkRequestId: string) =>
        new PostgreSqlTimelineForks(client, { artifacts }).fork(
          contextOn(target.timelineId),
          decodeForkRequest({
            version: 1,
            tenantId: target.tenantId,
            worldId: target.worldId,
            parentTimelineId: target.timelineId,
            forkRequestId,
          }),
        );

      // The snapshot the release before took of this head.
      const live = { ...target, partitionId: route.partitionId };
      const committed = (await snapshots.readCommitted(authorization, live))!;
      const document = decodePartitionState(committed.stored);
      const { visitors, entities } = document.state;
      expect(visitors).toMatchObject([{ ...identity, discoveries: ["beacon.axe-01"] }]);
      const before = { ...document, state: forgetVisitors(document.state) };
      const { scope, streamId, coveredPartitionSequence, coveredStreamSequence } = committed;
      const old = encodeSnapshotState(before, encodePartitionState(before));
      const compatibility = compatibilityBeforeVisitors(committed.packContentHash);
      const covering = {
        scope,
        streamId,
        coveredPartitionSequence,
        coveredStreamSequence,
        compatibility,
      };
      const artifact = await artifacts.put(authorization, {
        ...scope,
        artifactId: "snapshot-before-visitors" as ArtifactId,
        bytes: encodePartitionSnapshot({ ...covering, stored: old }),
        mediaType: "application/json",
        privacyClass: "public_scene",
        retentionClass: "durable",
      });
      await snapshots.record(authorization, {
        ...covering,
        snapshotId: `snapshot:${encodeURIComponent(live.timelineId)}:${encodeURIComponent(live.partitionId)}:${coveredPartitionSequence}`,
        stateHash: old.stateHash,
        artifactId: artifact.artifactId,
        privacyClass: artifact.privacyClass,
      });

      /** The timeline as the release before cut it, with or without a snapshot to start from. */
      const cutBefore = async ({ manifest, branchTimelineId }: ForkResult, pinned: boolean) => {
        const branchStateHash = worldStateHash({ ...before.state, timelineId: branchTimelineId });
        const { packContentHash: _pack, ...recorded } = compatibility;
        const earlier = {
          ...manifest,
          partitionHeads: manifest.partitionHeads.map((head) => ({
            ...head,
            stateHash: old.stateHash,
            branchStateHash,
          })),
          policyVersions: { ...manifest.policyVersions, compatibility: recorded },
          baseSnapshots: pinned ? manifest.baseSnapshots : [],
        };
        await sql(`SET session_replication_role=replica;
          UPDATE clockgrove.fork_manifests SET manifest='${JSON.stringify(earlier)}'::jsonb,
            manifest_hash='${forkManifestHash(earlier)}' WHERE branch_timeline_id='${branchTimelineId}'`);
      };
      const holdsVisitors = async (timelineId: string) => {
        const branch = { ...live, timelineId: decodeOpaqueId(timelineId, "TimelineId") };
        const at = await branches.readHistoryStart(contextOn(timelineId), {
          ...branch,
          spaceId: route.spaceId,
        });
        expect(at?.state).toMatchObject({ visitors, entities });
        const replay = await branches.verifyReplay(
          contextOn(target.timelineId),
          branch,
          "diagnostic",
        );
        expect(replay).toMatchObject({ verified: true, replay: { state: { visitors } } });
        return branch;
      };
      // The head has not moved since that snapshot, and a timeline is cut from it all the same.
      const now = await fork("cut-now");
      expect(now.manifest.baseSnapshots).toMatchObject([{ artifactId: artifact.artifactId }]);
      const pinned = await fork("cut-before");
      await cutBefore(pinned, true);
      const unpinned = await fork("cut-before-unpinned");
      await cutBefore(unpinned, false);
      await holdsVisitors(unpinned.branchTimelineId);
      // One nobody has acted on yet takes its first act, by a visitor who still holds the light.
      for (const { branchTimelineId } of [now, pinned]) {
        const branch = await holdsVisitors(branchTimelineId);
        await branches.materialize(
          contextOn(branchTimelineId, authorization.privacyCeiling),
          branch,
        );
        const drop = { kind: "drop", objectId: "beacon.hammer" };
        const { outcome } = await submit(
          `drop-${branchTimelineId}`,
          drop,
          1n,
          identity,
          undefined,
          branch.timelineId,
        );
        expect(outcome).toBe("committed");
        const replay = await branches.verifyReplay(
          contextOn(target.timelineId),
          branch,
          "diagnostic",
        );
        expect(replay).toMatchObject({ verified: true, replay: { state: { visitors } } });
      }
    });
  });
});
