import { PostgreSqlArtifactStore, PostgreSqlBranchTimelines } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { fixtureForkAuthor, forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-changeset.journey.postgres.test.ts";

it("compiles an author's changeset against the pinned branch cut after live advances", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference");
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author') WHERE principal_id='principal-runtime'",
      );
      const cut = await forkFixtureWorld(owner, "authoring-cut");
      const head = cut.manifest.partitionHeads[0]!;
      const scope = {
        tenantId: cut.manifest.tenantId,
        worldId: cut.manifest.worldId,
        timelineId: cut.branchTimelineId,
        spaceId: head.spaceId,
      };
      const author = fixtureForkAuthor(owner, "authoring-cut");
      const base = {
        timelineId: cut.manifest.parentTimelineId,
        heads: cut.manifest.partitionHeads.map((h) => ({
          partitionId: h.partitionId,
          revision: BigInt(h.stateRevision),
        })),
      };
      const changeset = {
        changesetId: "cs-rain",
        source: { kind: "hand-authored", authorRef: author.principalId },
        base,
        intentSummary: "Seed the preview weather.",
        assumptions: [],
        questions: [],
        operations: [
          {
            opId: "rain",
            action: "seed",
            kind: "environment",
            field: "weather.rainIntensity",
            value: 2500,
          },
        ],
        requiredGrants: [{ grant: "world.author.resources" }],
        expectedEffects: [],
        risks: [],
        compiler: { name: "hand", version: "1" },
      };
      const advanced = await owner.submit({
        ...advanceCommand(owner.world, "after-authoring-cut", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 7000 },
      });
      expect(advanced.status).toBe(200);
      await owner.withSqlClient(async (client) => {
        const branches = new PostgreSqlBranchTimelines(client, {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        });
        const catalog = {
          packContentHash: cut.manifest.pack.contentHash,
          pack: {
            archetypes: [],
            componentTypes: [],
            relationshipKinds: [],
            assets: [],
            policies: [],
            components: [],
            relationships: [],
            rules: [],
            schedules: [],
            assetBindings: [],
            policySlots: [],
          },
          commands: [],
          commandEffects: [],
        };
        const plan = await branches.compileChangeset(author, scope, changeset, catalog);
        expect(plan).toMatchObject({
          status: "applicable",
          branchTimelineId: cut.branchTimelineId,
          commands: [
            {
              type: "world.environment.seed",
              version: 1,
              payload: { schemaVersion: 1, opId: "rain" },
              commandId: expect.stringMatching(/^trusted:changeset:[a-f0-9]{64}$/u),
            },
          ],
        });
        expect(await branches.compileChangeset(author, scope, changeset, catalog)).toEqual(plan);
        expect(
          await branches.compileChangeset(
            author,
            scope,
            {
              ...changeset,
              base: {
                ...base,
                heads: base.heads.map((h) => ({ ...h, revision: h.revision + 1n })),
              },
            },
            catalog,
          ),
        ).toMatchObject({
          status: "refused",
          refusals: [{ code: "base_mismatch", path: "changeset.base.heads" }],
        });
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author') WHERE principal_id='principal-runtime'",
        );
        await expect(branches.compileChangeset(author, scope, changeset, catalog)).rejects.toThrow(
          "current author authority",
        );
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
