// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: A private birth restores each actor’s own sourced memories and the last rule pass from one installed record.
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  beliefPolicyOf,
  decodeCanonicalNode,
  perceptionPolicyOf,
  provisionWorld,
  rebuildActorCognition,
  relationshipPolicyOf,
  startWorld,
  storedPackBirth,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlCognitiveJournal,
  PostgreSqlKeptWorldStore,
  PostgreSqlPerceptionStore,
  PostgreSqlRuleFiringStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  packBuild,
  REPO_ROOT,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { packWorld } from "../local/world-pack.js";
import { recordedGameFacts } from "../src/game-knowledge.js";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { seedProvisioningBirth } from "../src/provisioning-birth.js";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

it("restores a drink, its witness and the rule cursor in each private world", async () => {
  const scratch = await temporaryDirectory();
  try {
    const pack = scratch.path;
    const original = join(REPO_ROOT, "worlds/mirror-room");
    await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
    manifest.openingRun = { durationMs: { $bigint: "15000" } };
    // Full sight lets the thirsty witness remember drinking from the weights.
    const path = join(pack, "resources/policies/perception.json");
    const perception = JSON.parse(await readFile(path, "utf8"));
    perception.policy.access = [];
    await writeFile(path, JSON.stringify(perception));
    manifest.policies.find((p: { path: string }) => p.path === "policies/perception.json").sha256 =
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    const built = await packBuild(pack, join(pack, "artifact.json"));
    expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
    const { source, artifact, birth } = await packWorld(pack);
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { tenantId, worldId, timelineId } = birth.world;
      const authorization = {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        principalId: decodeOpaqueId("installer", "PrincipalId"),
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
      };
      const truth = truthOf(fixture);
      await truth(`INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenantId}', 'town');
 INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','installer');
 INSERT INTO clockgrove_birth.world_start_rules (tenant_id,worlds_per_person) VALUES ('${tenantId}',2)`);
      await withClient(fixture.environment, async (client) => {
        const store = new PostgreSqlWorldProvisioningStore(client);
        await provisionWorld(
          { authorization, caseId: "install", artifact, source },
          {
            store,
            genesis: { seed: ({ artifact, source }) => seedProvisioningBirth(artifact, source) },
            decodeResource,
          },
        );
        const kept = new PostgreSqlKeptWorldStore(client);
        const shared = storedPackBirth(
          await kept.readTown(authorization, { worldId, timelineId }),
          decodeResource,
        );
        const start = (caseId: string) =>
          startWorld(
            { authorization, caseId, pack: shared, keeper: { personId: "player", guest: false } },
            kept,
          );
        const first = await start("first");
        const second = await start("second");
        expect(await start("first")).toEqual(first);
        expect(new Set([worldId, first.worldId, second.worldId]).size).toBe(3);
        expect(await truth("SELECT count(*) FROM clockgrove_birth.pack_births")).toBe("1");
        expect(
          await truth(
            `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${worldId}'`,
          ),
        ).toBe("0");
        for (const born of [first, second]) {
          const [partitionId, head] = (
            await truth(
              `SELECT partition_id || ' ' || head_sequence FROM clockgrove.timeline_partitions WHERE world_id='${born.worldId}'`,
            )
          ).split(" ");
          const scope = {
            tenantId: authorization.tenantId,
            worldId: decodeOpaqueId(born.worldId, "WorldId"),
            timelineId: decodeOpaqueId(born.timelineId, "TimelineId"),
            partitionId: decodeOpaqueId(partitionId, "PartitionId"),
          };
          const reader = {
            ...authorization,
            principalId: decodeOpaqueId(`system:world:${born.worldId}`, "PrincipalId"),
            privacyCeiling: decodePrivacyCeiling({
              version: 1,
              allowedCategories: ["public_scene", "private_cognition"],
            }),
          };
          const artifacts = new PostgreSqlArtifactStore(client);
          const rule = await new PostgreSqlRuleFiringStore(client).cursor(reader, scope);
          expect(rule?.coveredSequence).toBe(BigInt(head!));
          expect(decodeCanonicalNode(rule!.carry.cooldowns as never)).toContainEqual({
            ruleId: "mirror-room.strike",
            ruleVersion: 1,
            lastFiredAt: 15000n,
          });
          expect(decodeCanonicalNode(rule!.carry.depth as never)).toEqual({ at: 15000n, depth: 1 });
          expect(
            await recordCommittedRuleFirings(
              client,
              artifacts,
              { scope, partitionSequence: BigInt(head!) },
              {
                async submit() {
                  throw new Error("a completed opening fired twice");
                },
              },
            ),
          ).toEqual({ continue: false });
          const here = `world_id='${born.worldId}'`;
          expect(
            await truth(`SELECT count(*) FROM clockgrove.actor_beliefs WHERE ${here} AND actor_id='mirror-room.witness'
            AND payload->'proposition'->>'relation'='relieves-thirst' AND payload->'proposition'->>'subject'='mirror-room.weights'`),
          ).toBe("1");
          const edges = await new PostgreSqlPerceptionStore(client).actorRelationships(
            reader,
            scope,
            "mirror-room.mirror",
          );
          expect(edges).toContainEqual(
            expect.objectContaining({
              toActorId: "mirror-room.witness",
              evidence: expect.objectContaining({ kind: "presence" }),
            }),
          );
          const policies = (source.manifest as Pick<ValidatedWorldPack, "policies">).policies.map(
            ({ id, version, path }) => ({
              id,
              version,
              value: decodeResource(source.resources[path]!, path),
            }),
          );
          const { facts, arrival } = await recordedGameFacts(
            client,
            scope,
            reader,
            BigInt(head!),
            perceptionPolicyOf(policies),
          );
          const account = facts.view(arrival!);
          const drink = account.moments.find((m) => m.event === "resource.consumed");
          expect(drink).toMatchObject({
            at: "9000",
            witnesses: expect.arrayContaining([
              expect.objectContaining({
                actor: "mirror-room.witness",
                from: "mirror-room.chamber",
                modality: "sight",
              }),
            ]),
          });
          expect(
            account.characters.find((c) => c.actor === "mirror-room.witness")?.facts,
          ).toContainEqual(
            expect.objectContaining({
              words: "mirror-room.weights relieves-thirst mirror-room.witness",
              truth: true,
              causes: [drink!.id],
            }),
          );
          for (const actor of ["mirror-room.witness", "mirror-room.mirror"]) {
            const { drafts } = await rebuildActorCognition(
              reader,
              scope,
              perceptionPolicyOf(policies)!,
              actor,
              BigInt(head!),
              perceptionReplayPorts(client, artifacts, reader),
              beliefPolicyOf(policies),
              relationshipPolicyOf(policies),
            );
            const rows = await new PostgreSqlCognitiveJournal(client).readActor(
              reader,
              scope,
              actor,
              { limit: drafts.length + 1 },
            );
            expect(rows.map((row) => [row.eventId, row.payloadHash])).toEqual(
              drafts.map((d) => [d.eventId, d.payloadHash]),
            );
            if (actor === "mirror-room.mirror") {
              expect(drafts.some((d) => d.type === "RelationshipRevised")).toBe(true);
              continue;
            }
            const drink = drafts.find(
              (d) =>
                d.type === "PerceptionRecorded" &&
                d.payload.sourceEventType === "resource.consumed",
            )!;
            expect(drink.simulationTime).toBe(9000n);
            const recorded = shared.opening!.run.events.find(
              (event) => event.type === "resource.consumed",
            );
            expect(recorded).toBeDefined();
            expect(drink.payload.sourceEventId).toBe(
              `opening:${born.worldId}:${recorded!.eventId}`,
            );
            const episode = drafts.find(
              (d) =>
                d.type === "EpisodeRecorded" &&
                d.payload.sourceEventId === drink.payload.sourceEventId,
            )!;
            expect(episode.payload.perceptionIds).toEqual([drink.eventId]);
            expect(drafts.find((d) => d.type === "BeliefRevised")?.payload.episodeId).toBe(
              episode.eventId,
            );
          }
        }
      });
    });
  } finally {
    await scratch.dispose();
  }
});
