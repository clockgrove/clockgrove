import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PartitionSnapshotPorts,
  RuntimeAuthorizationContext,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  createPartitionSnapshot,
  decodeCanonicalNode,
  decodePartitionSnapshot,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  loadPartitionSnapshot,
  replayToSequence,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodePrivacyCeiling, type PrivacyCategory } from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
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
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandRequest,
  connect,
  type DatabaseFixture,
  holdCluster,
  type ProvisionedPartition,
  priorCognitionWriter,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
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
const portsFor = (authorization: RuntimeAuthorizationContext, db = client) => ({
  snapshots: new PostgreSqlSnapshotStore(db),
  artifacts: new PostgreSqlArtifactStore(db),
  events: new JournalRangeReader(
    new PostgreSqlJournalRangeSource(db, authorization),
    JOURNAL_EVENT_REGISTRY,
  ),
  birth: new PostgreSqlWorldProvisioningStore(db),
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

  it("records what each routine decision read of private cognition in a private record, and replays to the live hash without it", async () => {
    await execute("command-reads", 600_000n);
    // The receipt's retained routine drafts keep only the refs; the values read are in the private
    // record, keyed by the draft's index.
    const drafts = decodeCanonicalNode(
      JSON.parse(
        await truth(
          "SELECT result->'projectionDelta'->'decisionTraces'->'drafts' FROM clockgrove.command_receipts WHERE command_id = 'command-reads'",
        ),
      ),
    ) as readonly { readonly decision: DecisionTrace }[];
    const reading = drafts.flatMap(({ decision }, index) =>
      decision.beliefRefs.length + decision.memoryRefs.length === 0
        ? []
        : [`${index}|${decision.objectId}|${decision.simulationTime}`],
    );
    expect(reading.length).toBeGreaterThan(0);
    const rows = (
      await truth(
        "SELECT string_agg(draft_index || '|' || object_id || '|' || simulation_time || '|' || privacy_class || '|' || document::text || '|' || reads_hash, E'\\n' ORDER BY draft_index) FROM clockgrove.decision_cognition_reads WHERE command_id = 'command-reads'",
      )
    ).split("\n");
    expect(rows.map((row) => row.split("|").slice(0, 3).join("|"))).toEqual(reading);
    for (const row of rows) {
      const [, objectId, simulationTime, privacyClass, document, hash] = row.split("|");
      const record = decodeCanonicalNode(JSON.parse(document!));
      expect(privacyClass).toBe("private_cognition");
      expect(record).toEqual({
        kind: "clockgrove.decision-cognition-reads",
        version: 1,
        objectId,
        inputRevision: expect.any(BigInt),
        simulationTime: BigInt(simulationTime!),
        reads: [
          {
            ref: "scripted:cistern-memory",
            kind: "memory",
            targetObjectId: "beacon.cistern",
            value: 4000,
            effectiveAt: 1000n,
          },
        ],
      });
      expect(hash).toBe(sha256Hex(canonicalBytes(record)));
    }
    expect(
      await truth(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id = 'command-reads' AND result::text LIKE '%decision-cognition-reads%'",
      ),
    ).toBe("0");

    // The physical replay reads no private cognition row: under a ceiling without
    // `private_cognition` it reaches the live hash.
    const publicOnly = ceiling("public_scene");
    const live = (await new PostgreSqlSnapshotStore(client).readCommitted(publicOnly, scope))!;
    const replayed = await replayToSequence(
      publicOnly,
      scope,
      live.coveredPartitionSequence,
      live.packContentHash,
      portsFor(publicOnly),
    );
    expect(replayed.stateHash).toBe(live.stored.stateHash);
    const verified = await verifyPartitionReplay(publicOnly, scope, "exact", portsFor(publicOnly));
    expect([verified.verified, verified.mismatches]).toEqual([true, []]);
  });

  it("keeps a record written before migration 0094 as it is, reads it, and replays to the live hash", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const directory = await mkdtemp(join(tmpdir(), "cognition-upgrade-migrations-"));
      try {
        const migrations = new URL("../../../db/migrations/", import.meta.url);
        for (const name of await readdir(migrations))
          if (name === "contract-steps.json" || (name.endsWith(".sql") && name < "0094"))
            await copyFile(new URL(name, migrations), join(directory, name));
        await applyMigrations(fixture.tools, fixture.environment, {
          migrationDirectory: directory,
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      const prior = await provisionTestWorld(
        fixture,
        await testWorld(),
        "principal-prior",
        "clockgrove",
        priorCognitionWriter,
      );
      const sql = truthOf(fixture);
      // xmin is the row version: equal after the upgrade, the row was not rewritten.
      const row =
        "SELECT xmin || '|' || document_version || '|' || document::text || '|' || cognition_hash FROM clockgrove.partition_cognition";
      const before = await sql(row);
      await applyMigrations(fixture.tools, fixture.environment);
      expect(await sql(row)).toBe(before);
      expect(
        await sql(
          "SELECT count(*) FILTER (WHERE principal_id IS NULL AND command_id IS NULL AND authority_decision_id IS NULL) || '|' || count(*) FROM clockgrove.partition_cognition",
        ),
      ).toBe("1|1");

      const priorScope = {
        ...prior.partition.target,
        partitionId: prior.partition.route.partitionId,
      };
      const reader = (...allowedCategories: PrivacyCategory[]) => ({
        ...prior.authorization,
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories }),
      });
      await withClient(fixture.environment, async (upgraded) => {
        const store = new PostgreSqlSnapshotStore(upgraded);
        const both = reader("public_scene", "private_cognition");
        expect((await store.readCommitted(both, priorScope))?.cognition?.cognitionHash).toBe(
          before.split("|").at(-1),
        );
        // The next command reads the kept record as the kernel's input: its decisions record
        // what they read of it.
        const result = await executeWorldCommand(
          commandRequest(
            prior,
            advanceCommand(
              prior.world,
              "command-after-upgrade",
              prior.world.birth.state.simulationTime + 600_000n,
              null,
            ),
          ),
          { journal: new PostgreSqlWorldCommandJournal(upgraded), behavior: prior.behavior },
        );
        expect(result.outcome).toBe("committed");
        expect(
          await sql(
            "SELECT count(*) > 0 FROM clockgrove.decision_cognition_reads WHERE command_id = 'command-after-upgrade' AND document::text LIKE '%scripted:cistern-memory%'",
          ),
        ).toBe("t");
        expect(await sql(row)).toBe(before);
        for (const authorization of [reader("public_scene"), both]) {
          const live = (await store.readCommitted(authorization, priorScope))!;
          const replayed = await replayToSequence(
            authorization,
            priorScope,
            live.coveredPartitionSequence,
            live.packContentHash,
            portsFor(authorization, upgraded),
          );
          expect(replayed.stateHash).toBe(live.stored.stateHash);
        }
      });
    });
  }, 180_000);
});
