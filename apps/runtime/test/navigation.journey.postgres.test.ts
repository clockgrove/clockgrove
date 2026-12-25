// test-tier: 1
// test-seconds: 11.5
// test-claim: A scene client follows a manual anchor walk, replan, interruption and detour while
//   the owner refuses a blocked destination
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { previewSeedProjection } from "@clockgrove/simulator";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../packages/client/src/index.js";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
import { ports } from "../../../packages/simulator/cli/ports.js";
import { advanceCommand } from "./world-fixture.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/navigation.journey.postgres.test.ts";
const birth = 8_640_000_000n;
const objectId = "fixture.keeper";

it.skipIf(isNativeWorldOwnerChild())(
  "runs a manual walk in the reference world with a blocking herb",
  async () => {
    const pack = await mkdtemp(join(tmpdir(), "navigation-"));
    try {
      await cp("worlds/fixture/reference", pack, { recursive: true });
      const path = join(pack, "manifest.json");
      const manifest = JSON.parse(await readFile(path, "utf8"));
      const updateResource = async (entry: { path: string; sha256: string }, value: unknown) => {
        const bytes = encodeResource(value);
        await writeFile(join(pack, "resources", entry.path), bytes);
        entry.sha256 = createHash("sha256").update(bytes).digest("hex");
      };
      const herb = manifest.archetypes.find(
        (entry: { path: string }) => entry.path === "archetypes/herb.json",
      );
      const archetype = JSON.parse(await readFile(join(pack, "resources", herb.path), "utf8"));
      const obstacle = { type: "clockgrove.obstacle", version: 1 };
      archetype.components[obstacle.type] = { ...obstacle, state: { blockingRadius: 500n } };
      manifest.components.push(obstacle);
      await updateResource(herb, archetype);

      const behavior = manifest.policies.find(
        (entry: { path: string }) => entry.path === "policies/behavior.json",
      );
      const behaviorResource = JSON.parse(
        await readFile(join(pack, "resources", behavior.path), "utf8"),
      );
      delete behaviorResource.policy.utility;
      await updateResource(behavior, behaviorResource);
      const choiceRule = "rules/on-choice.json";
      manifest.rules = manifest.rules.filter(
        (entry: { path: string }) => entry.path !== choiceRule,
      );
      await rm(join(pack, "resources", choiceRule));
      for (const seed of manifest.cognitiveSeeds) await rm(join(pack, "resources", seed.path));
      manifest.cognitiveSeeds = [];
      const preview = await previewSeedProjection(
        { ...sdkSource(await readPackDirectory(pack)), manifest },
        ports,
      );
      if (!preview.ok) throw new Error(preview.error.message);
      manifest.expectedSeedProjectionHash = preview.value.actual;
      await writeFile(path, encodeResource(manifest));
      await runNativeWorldOwnerProcess(FILE, pack);
    } finally {
      await rm(pack, { recursive: true, force: true });
    }
  },
  60_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "streams the anchor walk, replacement, stop and detour, then refuses a blocked goal",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
      );
      const scope = decodeBrowserScope(owner.scope);
      let scene: SceneProjection | undefined;
      const client = new SceneProjectionClient(
        scope,
        async () => sceneSocket(scope, () => owner.token(), await owner.origin()),
        (status, _living, projection) => {
          if (status === "ready") scene = projection;
        },
      );
      const submit = async (key: string, type: string, payload: object) =>
        owner.submit({
          ...advanceCommand(
            owner.world,
            key,
            0n,
            BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states")),
          ),
          type,
          payload: { schemaVersion: 1, objectId, ...payload },
        });
      const movement = () => scene?.movements?.find((entry) => entry.objectId === objectId);
      const pose = (x: bigint) => ({
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [x, 8000n] },
      });
      const started = await submit("walk", "movement.start", {
        destination: { kind: "anchor", graphVersion: 1, anchorId: "tree-base" },
        unitsPerSecond: 1000n,
        observeUntil: birth,
      });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      try {
        await client.connect();
        await expect.poll(movement).toEqual({
          objectId,
          status: "active",
          startedAt: birth,
          unitsPerSecond: "1000",
          waypoints: [
            ["15000", "8000"],
            ["22000", "8000"],
            ["22000", "20000"],
          ],
          destination: ["22000", "20000"],
        });
        const changed = await submit("turn", "movement.replan", {
          at: birth + 5000n,
          destination: pose(22000n),
          unitsPerSecond: 2000n,
          observeUntil: birth + 5000n,
        });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        const replacement = {
          objectId,
          status: "active",
          startedAt: birth + 5000n,
          unitsPerSecond: "2000",
          waypoints: [
            ["20000", "8000"],
            ["22000", "8000"],
          ],
          destination: ["22000", "8000"],
        };
        await expect.poll(movement).toEqual(replacement);
        const stopped = await submit("stop", "movement.interrupt", { at: birth + 5500n });
        expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
        await expect
          .poll(movement)
          .toEqual({ ...replacement, status: "interrupted", endedAt: birth + 5500n });
        const around = await submit("around", "movement.start", {
          destination: pose(25000n),
          unitsPerSecond: 1000n,
        });
        expect(around.status, JSON.stringify(around.body)).toBe(200);
        await expect.poll(movement).toEqual({
          objectId,
          status: "completed",
          startedAt: birth + 5500n,
          endedAt: birth + 9662n,
          unitsPerSecond: "1000",
          waypoints: [
            ["21000", "8000"],
            ["22499", "7499"],
            ["23501", "7499"],
            ["25000", "8000"],
          ],
          destination: ["25000", "8000"],
        });
        const blocked = await submit("blocked", "movement.start", {
          destination: pose(23000n),
          unitsPerSecond: 1000n,
        });
        expect(blocked.status, JSON.stringify(blocked.body)).toBe(409);
        expect(decodeCanonicalNode(canonicalResponse(blocked.body))).toMatchObject({
          outcome: "rejected",
          value: {
            status: "refused",
            refusal: {
              code: "precondition-failed",
              path: "payload.destination",
              check: "movement.route@1",
            },
          },
          events: [],
        });
      } finally {
        client.disconnect();
      }
    });
  },
  60_000,
);
