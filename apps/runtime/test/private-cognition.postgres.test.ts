import type {
  PartitionSnapshotPorts,
  RuntimeAuthorizationContext,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  createPartitionSnapshot,
  decodePartitionSnapshot,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  loadPartitionSnapshot,
  replayToSequence,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodePrivacyCeiling, type PrivacyCategory } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandRequest,
  connect,
  type DatabaseFixture,
  holdCluster,
  type ProvisionedPartition,
  provisionTestWorld,
  testWorld,
  truthOf,
} from "./world-fixture.js";

// Issue 483 part 2: the fixture world's scripted cognition lives in `private_cognition` records, not in
// the `public_scene` partition state document or its snapshot artifact. One runtime connection serves
// every ceiling; table reads that bypass row-level security are admin SQL.
let cluster: Awaited<ReturnType<typeof holdCluster>>;
let client: ReturnType<typeof connect>;
let provisioned: ProvisionedPartition;
let scope: WorldPartitionScope;
let truth: (sql: string) => Promise<string>;

const ceiling = (...allowedCategories: PrivacyCategory[]): RuntimeAuthorizationContext => ({
  ...provisioned.authorization,
  privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories }),
});
const execute = (key: string, after: bigint) =>
  executeWorldCommand(
    commandRequest(
      provisioned,
      advanceCommand(
        provisioned.world,
        key,
        provisioned.world.birth.state.simulationTime + after,
        null,
      ),
    ),
    { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
  );
const portsFor = (authorization: RuntimeAuthorizationContext) => ({
  snapshots: new PostgreSqlSnapshotStore(client),
  artifacts: new PostgreSqlArtifactStore(client),
  events: new JournalRangeReader(
    new PostgreSqlJournalRangeSource(client, authorization),
    JOURNAL_EVENT_REGISTRY,
  ),
  birth: new PostgreSqlWorldProvisioningStore(client),
  decodeResource,
});

beforeAll(async () => {
  cluster = await holdCluster((fixture: DatabaseFixture) =>
    applyMigrations(fixture.tools, fixture.environment),
  );
  truth = truthOf(cluster.fixture);
  provisioned = await provisionTestWorld(cluster.fixture, await testWorld(), "principal-cognition");
  client = connect(cluster.fixture.environment);
  scope = { ...provisioned.partition.target, partitionId: provisioned.partition.route.partitionId };
  await execute("command-1", 60_000n);
}, 120_000);

afterAll(() => client?.close().then(() => cluster?.close()));

describe("private cognition storage", () => {
  it("keeps scripted cognition out of the public state and snapshot artifact, and restores to the live hash with or without it", async () => {
    const seeded = provisioned.world.birth.state.scriptedCognition;
    expect(seeded?.entries.map((entry) => entry.ref)).toEqual(["scripted:cistern-memory"]);
    // The live state document holds no cognition; the separate record is private_cognition.
    expect(
      await truth(
        "SELECT (document::text LIKE '%scripted:%')::text || '|' || (SELECT string_agg(privacy_class || ':' || (document::text LIKE '%scripted:cistern-memory%')::text, ',') FROM clockgrove.partition_cognition) FROM clockgrove.partition_states",
      ),
    ).toBe("false|private_cognition:true");

    // A public reader's committed state has no cognition; a private one joins the record.
    const publicOnly = ceiling("public_scene");
    const both = ceiling("public_scene", "private_cognition");
    const store = new PostgreSqlSnapshotStore(client);
    expect((await store.readCommitted(publicOnly, scope))?.cognition).toBeUndefined();
    const committed = (await store.readCommitted(both, scope))!;
    expect(committed.cognition).toBeDefined();
    const owner = new PostgreSqlWorldOwnerReader(client);
    const hydrateScope = {
      ...provisioned.partition.target,
      spaceId: provisioned.partition.route.spaceId,
    };
    expect((await owner.hydrate(publicOnly, hydrateScope)).document.state.scriptedCognition).toBe(
      undefined,
    );
    expect((await owner.hydrate(both, hydrateScope)).document.state.scriptedCognition).toEqual(
      seeded,
    );

    // The snapshot's artifact is public_scene and decodes with no actor belief or memory; its
    // cognition goes to a separate private_cognition record.
    const ports: PartitionSnapshotPorts = portsFor(both);
    const ref = await createPartitionSnapshot(both, scope, ports, committed);
    expect(ref.privacyClass).toBe("public_scene");
    const { bytes } = await ports.artifacts.get(both, { ...ref.scope, artifactId: ref.artifactId });
    const artifact = decodePartitionSnapshot(ref.snapshotId, bytes);
    expect(artifact.document.state.scriptedCognition).toBeUndefined();
    expect(new TextDecoder().decode(bytes)).not.toContain("scripted:");
    expect(
      await truth(
        `SELECT privacy_class || '|' || (document::text LIKE '%scripted:cistern-memory%')::text FROM clockgrove.snapshot_cognition WHERE snapshot_id = '${ref.snapshotId}'`,
      ),
    ).toBe("private_cognition|true");

    // Restore joins the record only for a reader that holds private_cognition.
    const pack = committed.packContentHash;
    expect(
      (await loadPartitionSnapshot(both, ref, pack, ports)).document.state.scriptedCognition,
    ).toEqual(seeded);
    expect(
      (await loadPartitionSnapshot(publicOnly, ref, pack, portsFor(publicOnly))).document.state
        .scriptedCognition,
    ).toBeUndefined();

    // Commands still read the private record (the kernel's input) under a public ceiling, and
    // restoring the snapshot and replaying to the head gives the live hash either way.
    await execute("command-2", 120_000n);
    const live = (await store.readCommitted(publicOnly, scope))!;
    expect(await truth("SELECT count(*) FROM clockgrove.partition_cognition")).toBe("1");
    for (const reader of [publicOnly, both]) {
      const replayed = await replayToSequence(
        reader,
        scope,
        live.coveredPartitionSequence,
        pack,
        portsFor(reader),
      );
      expect([replayed.start, replayed.stateHash]).toEqual([ref.snapshotId, live.stored.stateHash]);
      const verified = await verifyPartitionReplay(reader, scope, "exact", portsFor(reader));
      expect([verified.verified, verified.mismatches]).toEqual([true, []]);
    }

    // A registry-change migration retires stale snapshots with 0029's one statement, as the
    // migration owner: each snapshot's cognition record goes with it.
    expect(await truth("DELETE FROM clockgrove.snapshots")).toBe("DELETE 1");
    expect(
      await truth(
        "SELECT (SELECT count(*) FROM clockgrove.snapshots) || '|' || (SELECT count(*) FROM clockgrove.snapshot_cognition)",
      ),
    ).toBe("0|0");
  });
});
