import {
  changesetApplicationDeclaration,
  decodeCanonicalNode,
  mintAuthorityDecisionId,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlChangesetApplications,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { applyRegisteredChangeset } from "../src/branch-changesets.js";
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

        if (!("commands" in plan)) throw new Error("expected an applicable changeset");
        const declaration = changesetApplicationDeclaration(plan, cut.manifestHash);
        const storeScope = { ...scope, membershipId: author.worldMembershipId! };
        const id = declaration.evidence.id;
        const commandId = decodeOpaqueId("trusted:test-changeset-admission", "CommandId");
        const decisionId = mintAuthorityDecisionId(commandId);
        // The journal decision and durable registration are one transaction. The kernel command
        // still has no receipt, so the application must remain in progress.
        await withClient(owner.fixture.environment, async (runtime) => {
          const store = new PostgreSqlChangesetApplications(runtime);
          const authorization = {
            tenantId: scope.tenantId,
            principalId: author.principalId,
            privacyCeiling: author.privacyCeiling,
          };
          await withClientTransaction(runtime, { authorization }, async () => {
            const target = { version: 1, ...scope, kind: "world", id: scope.worldId };
            const attribution = {
              principalId: author.principalId,
              effectiveActorId: author.principalId,
              causalRootActionId: "action:test-changeset-admission",
            };
            await runtime.query(
              `INSERT INTO clockgrove.command_receipts(tenant_id,command_id,request_hash,command_bytes,target_address,
              status,provenance,attribution,action_id,correlation_id,expected)
              VALUES($1,$2,$3,$4,$5,'pending','attributed',$6,$7,'test-changeset','{}')`,
              [
                scope.tenantId,
                commandId,
                declaration.evidence.hash,
                declaration.canonical,
                JSON.stringify(target),
                JSON.stringify(attribution),
                attribution.causalRootActionId,
              ],
            );
            await runtime.query(
              `INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
              VALUES($1,$2,$3,'allow',$4,$5,$6,$7,$8)`,
              [
                scope.tenantId,
                decisionId,
                commandId,
                scope.worldId,
                scope.timelineId,
                attribution.causalRootActionId,
                JSON.stringify(attribution),
                JSON.stringify({
                  principalId: author.principalId,
                  worldMembershipId: storeScope.membershipId,
                  roles: author.roles,
                  grants: author.grants,
                  privacyCeiling: author.privacyCeiling,
                  changeset: declaration.evidence,
                }),
              ],
            );
            expect(
              await store.register(storeScope, { ...declaration, heads: [] }, decisionId),
            ).toBe("base_mismatch");
            expect(await store.register(storeScope, declaration, decisionId)).toBe("registered");
            expect(await store.register(storeScope, declaration, decisionId)).toBe("existing");
            await runtime.query(
              `UPDATE clockgrove.command_receipts SET status='committed',authority_decision_id=$3,result='{"status":"registered"}',committed_at=statement_timestamp()
              WHERE tenant_id=$1 AND command_id=$2`,
              [scope.tenantId, commandId, decisionId],
            );
          });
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
          const liveHead = () =>
            client.query(
              "SELECT revision,state_hash FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
              [scope.tenantId, scope.worldId, cut.manifest.parentTimelineId],
            );
          const before = (await liveHead()).rows;
          const runtimeBranches = new PostgreSqlBranchTimelines(runtime, {
            artifacts: new PostgreSqlArtifactStore(runtime),
            decodeResource,
          });
          const apply = () =>
            applyRegisteredChangeset(runtime, runtimeBranches, author, scope, plan);
          const applied = await apply();
          expect(applied).toMatchObject({
            status: "ready",
            commands: [
              {
                commandId: command!.commandId,
                receipt: {
                  status: "committed",
                  result: {
                    value: { status: "committed", eventCount: 1 },
                    events: [{ type: "weather.changed" }],
                  },
                  canonicalEventIds: [expect.any(String)],
                },
              },
            ],
          });
          const event = (
            await client.query(
              "SELECT payload->'kernelEvent' AS event FROM clockgrove.events WHERE event_id=$1",
              [applied.commands[0]!.receipt!.canonicalEventIds[0]],
            )
          ).rows[0] as { event: unknown };
          expect(decodeCanonicalNode(event.event)).toMatchObject({
            type: "weather.changed",
            payload: { rainIntensity: 2500 },
          });
          expect(await apply()).toEqual(applied);
          expect((await liveHead()).rows).toEqual(before);
          expect(
            (
              await client.query(
                "SELECT timeline_id,event_type,principal_id,attribution->>'worldMembershipId' AS membership FROM clockgrove.events WHERE tenant_id=$1 AND command_id=$2",
                [scope.tenantId, command!.commandId],
              )
            ).rows,
          ).toEqual([
            {
              timeline_id: scope.timelineId,
              event_type: "weather.changed",
              principal_id: author.principalId,
              membership: author.worldMembershipId,
            },
          ]);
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
        await expect(branches.compileChangeset(author, scope, changeset, catalog)).rejects.toThrow(
          "current author authority",
        );
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
