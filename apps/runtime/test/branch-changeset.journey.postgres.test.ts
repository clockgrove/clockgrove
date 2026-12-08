import {
  changesetAdmissionCommandId,
  changesetApplicationDeclaration,
  mintAuthorityDecisionId,
} from "@clockgrove/application";

import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlChangesetApplications,
  PostgreSqlPersistenceTransactionPort,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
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
      await withClient(owner.fixture.environment, async (client) => {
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

        if (!("commands" in plan)) throw new Error("expected an applicable changeset");
        const declaration = changesetApplicationDeclaration(plan, cut.manifestHash);
        const storeScope = { ...scope, membershipId: author.worldMembershipId! };
        const id = declaration.evidence.id;
        expect(await branches.admitChangeset(author, scope, changeset, catalog)).toMatchObject({
          status: "applicable",
          admission: "registered",
          changesetHash: plan.changesetHash,
        });
        const commandId = changesetAdmissionCommandId(
          author.principalId,
          author.requestId,
          scope.timelineId,
          true,
        );
        const decisionId = mintAuthorityDecisionId(commandId);
        await withClient(owner.fixture.environment, async (runtime) => {
          const store = new PostgreSqlChangesetApplications(runtime);
          const authorization = {
            tenantId: scope.tenantId,
            principalId: author.principalId,
            privacyCeiling: author.privacyCeiling,
          };
          expect(await store.admit(author, storeScope, declaration)).toBe("registered");
          const journal = new PostgreSqlPersistenceTransactionPort(runtime);
          const decision = await journal.withAuthorization(authorization, (tx) =>
            tx.getAuthorityDecision(decisionId),
          );
          expect(decision?.inputs.changeset).toEqual(declaration.evidence);
          expect(await store.admit(author, storeScope, declaration)).toBe("registered");
          expect(
            await store.admit(
              { ...author, requestId: author.requestId + "-again" },
              storeScope,
              declaration,
            ),
          ).toBe("existing");
          const wrongBase = { ...declaration, heads: [] };
          expect(
            await store.admit(
              { ...author, requestId: author.requestId + "-base" },
              storeScope,
              wrongBase,
            ),
          ).toBe("base_mismatch");
          const [command] = declaration.evidence.commands;
          await withClientTransaction(runtime, { authorization }, async () => {
            expect(await store.authorizeStep(storeScope, id, command!)).toBe(true);
            expect(
              await store.authorizeStep(storeScope, id, {
                ...command!,
                payloadHash: "0".repeat(64),
              }),
            ).toBe(false);
          });
          const record = await store.read(authorization, storeScope, id);
          expect(record).toMatchObject({
            changesetHash: plan.changesetHash,
            status: "applying",
            manifestHash: cut.manifestHash,
            commands: [{ ...declaration.evidence.commands[0], receipt: null }],
          });
          await expect(
            withClientTransaction(runtime, { authorization }, () =>
              store.register(storeScope, declaration, decisionId),
            ),
          ).rejects.toMatchObject({ code: "42501" });
          expect(
            await store.read(authorization, { ...storeScope, membershipId: "other-member" }, id),
          ).toBeNull();
        });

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
        await withClient(owner.fixture.environment, async (runtime) => {
          const store = new PostgreSqlChangesetApplications(runtime);
          expect(await store.admit(author, storeScope, declaration)).toBe("authority_refused");
          expect(await store.read(author, storeScope, id)).toBeNull();
        });
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.authority_decisions WHERE reason_code='world_author_required'",
          ),
        ).toBe("1");
        expect(await branches.admitChangeset(author, scope, changeset, catalog)).toEqual({
          status: "authority_refused",
        });
        await expect(branches.compileChangeset(author, scope, changeset, catalog)).rejects.toThrow(
          "current author authority",
        );
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
