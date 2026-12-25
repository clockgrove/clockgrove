// test-tier: 2
// test-seconds: 12.3
// test-claim: Wave 1 scenarios through the Journal match the pure simulator
// test-reason: Nightly (question 3): the same claim on a second runtime or path; the single-path
//   claim is proven in tier 0 or 1.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  decodeReplayBundle,
  encodeReplayBundle,
  type ReplayBundle,
  type ReplayBundleManifest,
  replayBundleSections,
} from "@clockgrove/application";
import { decodePrivacyCeiling } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  outputsDirectory,
  packOutputsDirectory,
  referenceBytes,
  scenarioReference,
  valueHash,
} from "../../../packages/simulator/cli/reference.js";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import {
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { SCENARIO_EXCLUSIONS, SCENARIOS } from "./journal-long-runs.js";
import {
  admin,
  bundleCheck,
  failedChecks,
  journalOutputs,
  mismatchReview,
  ParityCluster,
  type RunParity,
} from "./journal-parity.js";
import type { DatabaseFixture } from "./world-fixture.js";

/**
 * The per-PR subset, cut to stay under the 60 s per-file limit with rules executing (owner decision,
 * 2026-12-02, issue 525): the conformance run the negative controls tamper with, the rule chain
 * (firings at depth, its stop, a restart and an uninterrupted variant) and one live-versus-offline
 * pair. All committed scenarios and the long runs run in `pnpm test:long-run`.
 */
const PER_PR = [
  ["fixture", "neutral-conformance"],
  ["fixture", "rule-chain"],
  ["fixture/reference", "rain-shelter-comfort"],
] as const;

type Mutable = Pick<ReplayBundle, "birth"> & {
  events: string[];
  manifest: { -readonly [K in keyof ReplayBundleManifest]: ReplayBundleManifest[K] };
};

const whisper = { type: "VisitorSpeech", payload: { kind: "whisper", text: "private" } };

/** Bundle edits; `resealed` recomputes the section hashes, so only replay can catch the edit. */
const BUNDLE_TAMPERS: readonly (readonly [string, boolean, (bundle: Mutable) => void])[] = [
  [
    "altered event",
    false,
    (b) => (b.events[1] = b.events[1]!.replace(/(?<="recordedAt": "\d)\d/u, "9")),
  ],
  [
    "altered event, resealed",
    true,
    (b) => {
      const event = JSON.parse(b.events[1]!);
      b.events[1] = JSON.stringify({ ...event, payload: { ...event.payload, tampered: 1 } });
    },
  ],
  [
    "whisper, resealed",
    true,
    (b) => (b.events[1] = JSON.stringify({ ...JSON.parse(b.events[1]!), ...whisper })),
  ],
  ["reordered events, resealed", true, (b) => b.events.splice(1, 2, b.events[2]!, b.events[1]!)],
  ["altered final hash", false, (b) => (b.manifest.expected = { finalStateHash: "0".repeat(64) })],
  [
    "altered manifest",
    false,
    (b) => {
      b.manifest.compatibility = {
        ...b.manifest.compatibility,
        kernelRegistryHash: "0".repeat(64),
      };
    },
  ],
];

/** One hex digit after the random state flipped, so the text stays well formed but its hash changes. */
function flipHex(text: string): string {
  const marker = text.indexOf("randomState");
  expect(marker).toBeGreaterThan(0);
  const at = text.slice(marker).search(/[0-9a-f](?=[0-9a-f])/u) + marker;
  return `${text.slice(0, at)}${text[at] === "0" ? "1" : "0"}${text.slice(at + 1)}`.trim();
}

// What a journal parity failure of a committed scenario gives a reviewer: the failing Journal run's
// full output kept in the scenario's outputs directory, and the parts that differ from the reference.
const output = (events: readonly unknown[]): Uint8Array => {
  const contents = {
    pack: { id: "pack" },
    artifact: { id: "artifact" },
    runs: [{ name: "main", finalStateHash: "final", events, commands: [] }],
  };
  return canonicalBytes({ ...contents, bundleHash: valueHash(contents) });
};

const made: string[] = [];
afterEach(async () => {
  for (const pack of made.splice(0)) {
    await rm(packOutputsDirectory(pack), { recursive: true, force: true });
    await rm(pack, { recursive: true, force: true });
  }
});

async function pack(reference: Uint8Array): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "journal-parity-outputs-"));
  made.push(directory);
  await mkdir(path.join(directory, "goldens"));
  await writeFile(
    path.join(directory, "goldens", "scene.json"),
    referenceBytes(scenarioReference(reference)),
  );
  return directory;
}

describe("Wave 1 scenarios through the Journal match the pure simulator", () => {
  it("matches the golden for every run, and reports a corrupted projection byte, a dropped schedule row, a tampered birth, a corrupt or disagreeing snapshot, a truncated suffix or a tampered bundle", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const cluster = await ParityCluster.create(fixture);
      const results: RunParity[] = [];
      let conformance: ReadonlyMap<string, string> | undefined;
      for (const [pack, scenario] of PER_PR) {
        const { runs, databases } = await cluster.scenario(pack, scenario);
        if (scenario === "neutral-conformance") conformance = databases;
        results.push(...runs);
      }
      expect(failedChecks(results), mismatchReview(results)).toEqual([]);
      expect(results.map((run) => `${run.scenario}:${run.run}`)).toEqual([
        "neutral-conformance:main",
        "rule-chain:main",
        "rule-chain:uninterrupted",
        "rain-shelter-comfort:main",
        "rain-shelter-comfort:offline",
      ]);
      expect(results.every((run) => run.kernelCalls > 0 && run.events > 0)).toBe(true);

      // Negative controls, each on a scratch copy of a matching run's database.
      const world = await cluster.world("fixture");
      const reference = conformance?.get("main");
      if (reference === undefined) throw new Error("the conformance run kept no database");
      const parity = (database: string) =>
        cluster.scenarioChecks("fixture", "neutral-conformance", "main", database);

      // One byte of the stored projection document changes.
      const corrupted = await cluster.clone(reference);
      const document = await admin(
        fixture,
        `SELECT document::text FROM clockgrove.partition_states WHERE partition_id = '${world.partition.route.partitionId}'`,
        corrupted,
      );
      await cluster.tamper(
        corrupted,
        `UPDATE clockgrove.partition_states SET document = $parity$${flipHex(document)}$parity$::jsonb
          WHERE partition_id = '${world.partition.route.partitionId}';`,
      );
      expect(await parity(corrupted)).toContain("main:projection");

      // One pending schedule row is dropped (the guard trigger is bypassed in the scratch copy).
      const dropped = await cluster.clone(reference);
      await cluster.tamper(
        dropped,
        `SET session_replication_role = replica;
         DELETE FROM clockgrove.partition_schedules
          WHERE ctid = (SELECT ctid FROM clockgrove.partition_schedules WHERE status = 'pending'
                         ORDER BY due_at DESC LIMIT 1);`,
      );
      expect(await parity(dropped)).toContain("main:projection");

      // One stored birth section takes another's node: the birth no longer reproduces its seed hash.
      const born = await cluster.clone(reference);
      await cluster.tamper(
        born,
        `SET session_replication_role = replica;
         UPDATE clockgrove_birth.birth_state_sections
            SET node = (SELECT node FROM clockgrove_birth.birth_state_sections ORDER BY section DESC LIMIT 1)
          WHERE section = (SELECT min(section) FROM clockgrove_birth.birth_state_sections);`,
      );
      expect(
        await cluster.scenarioChecks("fixture", "neutral-conformance", "main", born, true),
      ).toEqual([
        "main:replay ReplayIntegrityError(birth)",
        "main:bundle ReplayIntegrityError(birth)",
      ]);

      // Bundle controls, verified offline: the conformance bundle, edited in memory.
      const bundle = await cluster.exportBundle("fixture", reference, world.authorization);
      const whispered = await cluster.clone(reference);
      await cluster.tamper(
        whispered,
        `SET session_replication_role = replica;
         UPDATE clockgrove.events SET event_bytes = convert_to(
           (convert_from(event_bytes,'UTF8')::jsonb ||
             '${JSON.stringify(whisper)}'::jsonb)::text,
           'UTF8') WHERE partition_sequence = 2;`,
      );
      await expect(
        cluster.exportBundle("fixture", whispered, world.authorization),
      ).rejects.toMatchObject({
        reason: "privacy",
      });
      const verdicts: Record<string, string | undefined> = {};
      for (const [name, resealed, edit] of BUNDLE_TAMPERS) {
        const edited = structuredClone(decodeReplayBundle(bundle)) as Mutable;
        edit(edited);
        if (resealed) edited.manifest.sections = replayBundleSections(edited.birth, edited.events);
        verdicts[name] = (await bundleCheck(encodeReplayBundle(edited), "")).detail;
      }
      verdicts["truncated bundle"] = (await bundleCheck(bundle.subarray(0, -1), "")).detail;
      // A ceiling without public_scene exports no events, so its bundle cannot verify.
      const lower = {
        ...world.authorization,
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
      };
      verdicts["ceiling without public_scene"] = (
        await bundleCheck(await cluster.exportBundle("fixture", reference, lower), "")
      ).detail;
      expect(verdicts).toEqual({
        "whisper, resealed": "ReplayBundleIntegrityError(privacy)",
        "altered event": "ReplayBundleIntegrityError(section-hash)",
        "altered event, resealed": "JournalReadIntegrityError(payload-hash-mismatch)",
        "reordered events, resealed": "JournalReadIntegrityError(sequence-gap)",
        "altered final hash": "ReplayBundleIntegrityError(final-state)",
        "altered manifest": "ReplayBundleIncompatibleError(kernelRegistryHash)",
        "truncated bundle": "ReplayBundleIntegrityError(malformed)",
        "ceiling without public_scene": "JournalReadIntegrityError(sequence-gap)",
      });

      // Snapshot controls, each on a scratch copy with the guard triggers bypassed.
      const partition = world.partition.route.partitionId;
      const scratch = async (sql: string) => {
        const database = await cluster.clone(reference);
        await cluster.tamper(database, `SET session_replication_role = replica; ${sql}`);
        return cluster.scenarioChecks("fixture", "neutral-conformance", "main", database, true);
      };
      // The latest snapshot below the head has one document byte flipped, under a matching content hash.
      const latest = `(SELECT artifact_id FROM clockgrove.snapshots WHERE covered_partition_sequence <
        (SELECT covered_head_sequence FROM clockgrove.partition_states) ORDER BY covered_partition_sequence DESC LIMIT 1)`;
      const bytes = await admin(
        fixture,
        `SELECT convert_from(inline_content, 'UTF8') FROM clockgrove.artifact_references WHERE artifact_id = ${latest}`,
        reference,
      );
      const flippedBytes = `convert_to($s$${flipHex(bytes)}$s$, 'UTF8')`;
      expect(
        await scratch(`UPDATE clockgrove.artifact_references SET inline_content = ${flippedBytes},
          content_hash = 'sha256:' || encode(sha256(${flippedBytes}), 'hex') WHERE artifact_id = ${latest};`),
      ).toEqual(["main:snapshot-replay SnapshotIntegrityError(document-hash-mismatch)"]);
      // The earliest snapshot records the latest snapshot's state hash: its checkpoint disagrees with replay.
      expect(
        await scratch(`UPDATE clockgrove.snapshots SET state_hash = (SELECT state_hash FROM clockgrove.snapshots
            ORDER BY covered_partition_sequence DESC LIMIT 1)
          WHERE covered_partition_sequence = (SELECT min(covered_partition_sequence) FROM clockgrove.snapshots);`),
      ).toEqual([expect.stringMatching(/^main:checkpoints checkpoint:snapshot:\S+$/u)]);
      // The partition's last event is gone and its heads step back: the suffix ends before the live head.
      expect(
        await scratch(`WITH gone AS (DELETE FROM clockgrove.events WHERE partition_id = '${partition}' AND partition_sequence =
            (SELECT max(partition_sequence) FROM clockgrove.events WHERE partition_id = '${partition}') RETURNING stream_id),
          head AS (UPDATE clockgrove.timeline_partitions SET head_sequence = head_sequence - 1 WHERE partition_id = '${partition}')
          UPDATE clockgrove.streams SET current_sequence = current_sequence - 1 FROM gone WHERE streams.stream_id = gone.stream_id;`),
      ).toContain("main:replay ReplayIntegrityError(truncated)");

      // The untouched copy still matches.
      expect(await parity(await cluster.clone(reference))).toEqual([]);
    });
  }, 240_000);

  it("the long runs list every committed scenario, or exclude it in writing", async () => {
    const committed: string[] = [];
    const worlds = path.join(REPO_ROOT, "worlds");
    for (const entry of await readdir(worlds, { recursive: true, withFileTypes: true })) {
      if (
        entry.isFile() &&
        path.basename(entry.parentPath) === "scenarios" &&
        entry.name.endsWith(".json")
      )
        committed.push(
          `${path.relative(worlds, path.dirname(entry.parentPath))}/${entry.name.slice(0, -".json".length)}`,
        );
    }
    const listed = SCENARIOS.map(([pack, scenario]) => `${pack}/${scenario}`);
    expect([...listed, ...Object.keys(SCENARIO_EXCLUSIONS)].sort()).toEqual(committed.sort());
  });

  it("keeps the diverging Journal output and names the scenario, run, differing part and outputs directory", async () => {
    const directory = await pack(output([{ kind: "expected" }]));
    const diverged = output([{ kind: "journal" }]);
    const outputs = await journalOutputs(directory, "scene", diverged);
    expect(outputs).toContain("runs[main].events");
    expect(outputs).toContain(outputsDirectory(directory, "scene"));
    const kept = /actual (\S+\.json)/u.exec(outputs)?.[1];
    expect(kept).toBeDefined();
    expect(new Uint8Array(await readFile(kept!))).toEqual(diverged);

    const run = {
      pack: "fixture",
      scenario: "scene",
      run: "main",
      reference: "golden",
      checks: [{ id: "step", passed: false, detail: "call 3" }],
      passed: false,
      outputs,
    } as unknown as RunParity;
    expect(mismatchReview([run])).toBe(
      `journal parity fixture/scene:main against the golden: step (call 3); ${outputs}`,
    );
  });

  it("keeps a matching Journal output and says the difference is in the database", async () => {
    const same = output([{ kind: "expected" }]);
    const directory = await pack(same);
    const outputs = await journalOutputs(directory, "scene", same);
    expect(outputs).toContain("matches the reference");
    const kept = /: (\S+\.json)$/u.exec(outputs)?.[1];
    expect(new Uint8Array(await readFile(kept!))).toEqual(same);
  });
});
