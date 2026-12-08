import {
  appliedPreviewIntent,
  changesetAdmissionCommandId,
  changesetApplicationDeclaration,
  compareRecordedPreviewDecisionStep,
  decodeCanonicalNode,
  mintAuthorityDecisionId,
  verifyPreviewControlCut,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeOpaqueId, decodeRecordedWhy } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlChangesetApplications,
  PostgreSqlPersistenceTransactionPort,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { fixtureForkAuthor, forkFixtureWorld } from "./world-owner/fork.js";
import {
  canonicalResponse,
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
        `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe','runtime:world-inspect'])), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      const cut = await forkFixtureWorld(owner, "authoring-cut");
      const control = await forkFixtureWorld(owner, "unchanged-control");
      const differentlyBudgeted = await forkFixtureWorld(owner, "different-input-budget");
      const head = cut.manifest.partitionHeads[0]!;
      const scope = {
        tenantId: cut.manifest.tenantId,
        worldId: cut.manifest.worldId,
        timelineId: cut.branchTimelineId,
        spaceId: head.spaceId,
      };
      const author = fixtureForkAuthor(owner, "authoring-cut");
      expect(control.manifestHash).not.toBe(cut.manifestHash);
      verifyPreviewControlCut(scope, cut, control);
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
        const admitted = await branches.admitChangeset(author, scope, changeset, catalog);
        expect(admitted).toMatchObject({
          status: "applicable",
          admission: "registered",
          changesetHash: plan.changesetHash,
        });
        if (!("commands" in admitted)) throw new Error("expected an admitted plan");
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
          expect(appliedPreviewIntent(record, admitted, cut)).toEqual({
            status: "application_not_ready",
            applicationStatus: "applying",
          });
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
            owner.withSqlClient((db) =>
              db.query(
                "SELECT revision,state_hash FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4",
                [scope.tenantId, scope.worldId, cut.manifest.parentTimelineId, scope.spaceId],
              ),
            );
          const waiting = advanceCommand(owner.world, "advance-pending-edit", 1n, null);
          const pending = await owner.submit(
            { ...waiting, target: { ...waiting.target, timelineId: scope.timelineId } },
            { timelineId: scope.timelineId },
          );
          expect(pending.status).toBe(409);
          expect(pending.body).toEqual({ error: "branch_apply_pending" });
          const before = (await liveHead()).rows;
          expect(before).toHaveLength(1);
          const runtimeBranches = new PostgreSqlBranchTimelines(runtime, {
            artifacts: new PostgreSqlArtifactStore(runtime),
            decodeResource,
          });
          const apply = () =>
            applyBranchChangeset(runtime, runtimeBranches, author, scope, changeset, catalog);
          const applied = await apply();
          if (!("commands" in applied)) throw new Error("expected a registered application");
          expect(appliedPreviewIntent(applied, admitted, cut)).toMatchObject({
            status: "ready",
            intended: {
              label: "intended",
              summary: "Seed the preview weather.",
              changesetId: "cs-rain",
              changesetHash: plan.changesetHash,
              operations: [
                {
                  opId: "rain",
                  action: "seed",
                  target: "environment",
                  subject: { id: "weather.rainIntensity" },
                },
              ],
            },
            hypotheses: { label: "hypothesis", expectedEffects: [] },
          });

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
          expect(await apply()).toEqual(applied);
          expect((await liveHead()).rows).toEqual(before);
          const { rows } = await owner.withSqlClient((db) =>
            db.query(
              "SELECT timeline_id,event_type,principal_id,attribution->>'worldMembershipId' AS membership,payload->'kernelEvent' AS event FROM clockgrove.events WHERE tenant_id=$1 AND command_id=$2",
              [scope.tenantId, command!.commandId],
            ),
          );
          expect(rows).toMatchObject([
            {
              timeline_id: scope.timelineId,
              event_type: "weather.changed",
              principal_id: author.principalId,
              membership: author.worldMembershipId,
            },
          ]);
          expect(decodeCanonicalNode((rows[0] as { event: unknown }).event)).toMatchObject({
            type: "weather.changed",
            payload: { rainIntensity: 2500 },
          });
        });

        const actor = decodeOpaqueId("fixture.keeper", "ObjectId");
        const through = BigInt(cut.manifest.forkSimulationTime) + 21_600_000n;
        const run = async (fork: typeof cut, key: string, maxInputs = 1024) => {
          const { branchTimelineId: timelineId } = fork;
          const cmd = advanceCommand(owner.world, key, through, null, {
            maxInputs,
            maxEvents: 4096,
          });
          const accepted = await owner.submit(
            { ...cmd, target: { ...cmd.target, timelineId } },
            { timelineId },
          );
          expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
          const advance = decodeCanonicalNode(
            canonicalResponse(accepted.body),
          ) as WorldCommandResult;
          expect(advance.value).toMatchObject({
            status: "committed",
            complete: true,
            simulationTime: through.toString(),
          });
          const observed = await owner.request("/v1/runtime/why", {
            version: 1,
            ...owner.scope,
            timelineId,
            commandId: advance.commandId,
          });
          expect(observed.status, JSON.stringify(observed.body)).toBe(200);
          const why = decodeRecordedWhy(observed.body);
          expect(why.traces.drafts.some((draft) => draft.objectId === actor)).toBe(true);
          return { fork, advance, why, ceiling: author.privacyCeiling };
        };
        const unchanged = await run(control, "no-change-control");
        const comparison = await run(cut, "recorded-weather-preview");
        expect(
          compareRecordedPreviewDecisionStep(scope, actor, through, unchanged, comparison),
        ).toEqual({ label: "consequence", status: "unchanged" });
        expect(
          compareRecordedPreviewDecisionStep(scope, actor, through + 1n, unchanged, comparison),
        ).toEqual({ label: "consequence", status: "unavailable" });
        expect(() => verifyPreviewControlCut(scope, cut, cut)).toThrow("branch_base_mismatch");

        const request = {
          version: 1,
          section: "first-decision",
          ...owner.scope,
          actorId: actor,
          previewTimelineId: cut.branchTimelineId,
          controlTimelineId: control.branchTimelineId,
          changesetId: changeset.changesetId,
          previewCommandId: comparison.advance.commandId,
          controlCommandId: unchanged.advance.commandId,
          through: through.toString(),
        };
        const compare = (override = {}) =>
          owner.request("/v1/runtime/previews/compare", { ...request, ...override });
        const response = await compare();
        expect(response, JSON.stringify(response.body)).toMatchObject({
          status: 200,
          body: { label: "consequence", status: "unchanged" },
        });
        expect((await compare({ previewCommandId: unchanged.advance.commandId })).body).toEqual({
          label: "consequence",
          status: "unavailable",
        });
        expect((await compare({ controlTimelineId: cut.branchTimelineId })).status).toBe(409);
        expect((await compare({ through: "-1" })).status).toBe(400);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='preview-comparison' AND decision='allow' AND reason_code='served'",
          ),
        ).toBe("2");
        const otherBudget = await run(differentlyBudgeted, "other-budget", 1023);
        expect(
          (
            await compare({
              controlTimelineId: differentlyBudgeted.branchTimelineId,
              controlCommandId: otherBudget.advance.commandId,
            })
          ).body,
        ).toEqual({ error: "branch_base_mismatch" });
        expect((await compare({ actorId: "a".repeat(64 * 1024) })).status).toBe(413);
        expect(
          (
            await compare({
              previewTimelineId: control.branchTimelineId,
              controlTimelineId: cut.branchTimelineId,
            })
          ).body,
        ).toEqual({ error: "branch_base_mismatch" });
        const later = await forkFixtureWorld(owner, "control-after-live-change");
        expect(() => verifyPreviewControlCut(scope, cut, later)).toThrow("branch_base_mismatch");
        expect((await compare({ controlTimelineId: later.branchTimelineId })).body).toEqual({
          error: "branch_base_mismatch",
        });
        // An open continuation retains the parent queue in a branch-addressed read seed.
        const partial = await owner.submit(
          advanceCommand(owner.world, "open-comparison-cut", through * 10n, null, {
            maxInputs: 1,
            maxEvents: 256,
          }),
        );
        expect(partial.status).toBe(200);
        expect(
          (decodeCanonicalNode(canonicalResponse(partial.body)) as WorldCommandResult).value,
        ).toMatchObject({ status: "committed", complete: false });
        const query = new URLSearchParams(owner.scope);
        for (const route of ["rule-passes", "perception-passes"]) {
          const settled = await owner.request(`/scene/${route}?${query}`, null);
          expect(settled.status, JSON.stringify(settled.body)).toBe(200);
        }
        const partialPreview = await forkFixtureWorld(owner, "partial-preview");
        const partialControl = await forkFixtureWorld(owner, "partial-control");
        expect(
          partialPreview.manifest.scheduleHashes.some(
            (schedule) => schedule.readSeed !== undefined,
          ),
        ).toBe(true);
        verifyPreviewControlCut(scope, partialPreview, partialControl);

        // Both plans validate against the original fork; the second must refuse at the
        // already-created space before it reaches the final weather command.
        const space = {
          opId: "pond-space",
          action: "create",
          target: "space",
          id: "pond-space",
          symbol: null,
          region: {
            regionId: "pond-space",
            version: 1,
            frameId: "frame-grove",
            frameVersion: 1,
            shape: { kind: "circle", center: [30n, 30n], radius: 2n },
          },
        };
        await withClient(owner.fixture.environment, async (runtime) => {
          const store = new PostgreSqlBranchTimelines(runtime, {
            artifacts: new PostgreSqlArtifactStore(runtime),
            decodeResource,
          });
          const apply = (key: string, operations: readonly unknown[], grants: string[]) =>
            applyBranchChangeset(
              runtime,
              store,
              { ...author, requestId: key },
              scope,
              {
                ...changeset,
                changesetId: key,
                operations,
                requiredGrants: grants.map((grant) => ({ grant })),
              },
              catalog,
            );
          expect(await apply("first-space", [space], ["world.author.spaces"])).toMatchObject({
            status: "ready",
          });
          const newSpace = {
            ...space,
            opId: "island",
            id: "island",
            region: { ...space.region, regionId: "island" },
          };
          const fail = () =>
            apply(
              "conflicting-space",
              [newSpace, space, ...changeset.operations],
              ["world.author.spaces", "world.author.resources"],
            );
          const failure = await fail();
          expect(failure).toMatchObject({
            status: "apply_failed",
            commands: [
              {
                opId: "island",
                receipt: { status: "committed", result: { events: [{ type: "space.authored" }] } },
              },
              {
                opId: "pond-space",
                receipt: {
                  status: "rejected",
                  result: {
                    value: {
                      status: "refused",
                      refusal: { code: "invalid-input", path: "payload" },
                    },
                  },
                },
              },
              { opId: "rain", receipt: null },
            ],
          });
          expect(await fail()).toEqual(failure);
          const firstPlan = await store.admitChangeset(author, scope, changeset, catalog);
          if (!("commands" in firstPlan)) throw new Error("expected a registered changeset");
          const original = await new PostgreSqlChangesetApplications(runtime).read(
            author,
            { ...scope, membershipId: author.worldMembershipId! },
            changeset.changesetId,
          );
          expect(original).toMatchObject({ status: "ready", branchStatus: "apply_failed" });
          expect(appliedPreviewIntent(original, firstPlan, cut)).toEqual({
            status: "application_not_ready",
            applicationStatus: "apply_failed",
          });
        });
        const blockedComparison = await compare();
        expect(blockedComparison).toEqual({ status: 409, body: { error: "branch_apply_failed" } });
        const attempt = advanceCommand(owner.world, "failed-branch-advance", through + 1n, null);
        const held = await owner.submit(
          { ...attempt, target: { ...attempt.target, timelineId: scope.timelineId } },
          { timelineId: scope.timelineId },
        );
        expect(held.status, JSON.stringify(held.body)).toBe(409);
        expect(held.body).toMatchObject({ error: "branch_apply_failed" });
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='failed-branch-advance'",
          ),
        ).toBe("0");
        const earlier = await run(cut, "recorded-weather-preview");
        expect(earlier.advance).toEqual(comparison.advance);
        const unaffected = control.branchTimelineId;
        const sibling = await owner.submit(
          { ...attempt, target: { ...attempt.target, timelineId: unaffected } },
          { timelineId: unaffected },
        );
        expect(sibling.status).toBe(200);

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
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-runtime'`,
        );
        expect((await compare()).body).toEqual({ label: "consequence", status: "withheld" });
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='preview-comparison' AND reason_code='withheld'",
          ),
        ).toBe("1");
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author') WHERE principal_id='principal-runtime'",
        );
        expect((await compare()).status).toBe(403);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='preview-comparison' AND decision='deny'",
          ),
        ).toBe("1");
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
