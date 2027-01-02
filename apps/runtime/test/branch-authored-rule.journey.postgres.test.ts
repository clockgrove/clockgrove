// test-tier: 2
// test-seconds: 12.2
// test-claim: Current author installs a rule on a fork, and only a later branch operation produces
//   its recorded command
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { decodeCanonicalNode } from "@clockgrove/application";
import { decodePreviewDecisionComparison } from "@clockgrove/contracts";
import { worldRuleCommandEffects } from "@clockgrove/kernel";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { compareCausalEvents, readCausalWindow } from "../src/preview-causal-events.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  settleAuthoringRules,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("activates a creator's rule only for later committed branch events", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(
      "apps/runtime/test/branch-authored-rule.journey.postgres.test.ts",
      "fixture/reference",
    );
  await withNativeWorldOwner(
    async (owner) => {
      const ctx = await authoringFixture(owner, "rule-author");
      const { author, scope, common, catalog } = ctx;
      const ruleId = "fixture.authored-rain";
      const rule = {
        schemaVersion: 1,
        id: ruleId,
        version: 1,
        trigger: { kind: "event", eventType: "space.authored", eventVersion: 1 },
        condition: null,
        bindings: [],
        budget: { cooldownMs: 0n, maxDepth: 2, maxFanout: 1 },
        intents: [
          {
            commandType: "world.weather.set",
            commandVersion: 2,
            payload: { rainIntensity: { op: "literal", type: "integer", value: 6700n } },
          },
        ],
      };
      // Another of the creator's rules: the keeper looks to the gate when the herb goes (issue 2178).
      const literal = { op: "literal", type: "string", value: "fixture.fence-gate" };
      const looks = {
        ...rule,
        id: "fixture.authored-look",
        trigger: {
          kind: "perception",
          characterId: "fixture.keeper",
          sense: "sight",
          eventType: "object.retired",
          aboutId: "fixture.herb",
        },
        intents: [
          { commandType: "character.turn", commandVersion: 1, payload: { towardId: literal } },
        ],
      };
      const space = (id: string) => ({
        opId: id,
        action: "create",
        target: "space",
        id,
        symbol: null,
        region: {
          regionId: id,
          version: 1,
          frameId: "frame-grove",
          frameVersion: 1,
          shape: { kind: "circle", center: [30n, 30n], radius: 2n },
        },
      });
      const weather = { type: "world.weather.set", version: 2 };
      const authoringCatalog = {
        ...catalog,
        commands: [weather, { type: "character.turn", version: 1 }],
        commandEffects: worldRuleCommandEffects(),
      };
      await withClient(owner.fixture.environment, async (runtime) => {
        const branches = authoringBranches(runtime);
        const apply = (edit: Record<string, unknown> & { changesetId: string }) =>
          applyBranchChangeset(
            runtime,
            branches,
            fixtureForkAuthor(owner, `edit-${edit.changesetId}`),
            scope,
            { ...common, ...edit },
            authoringCatalog,
          );
        const create = {
          opId: "rain-rule",
          action: "create",
          target: "rule",
          id: ruleId,
          symbol: null,
          rule,
        };
        const introduce = {
          changesetId: "introduce-rule",
          intentSummary: "Set rain after a new space is authored.",
          requiredGrants: [{ grant: "world.author.spaces" }, { grant: "world.author.rules" }],
          operations: [
            space("earlier-space"),
            create,
            { ...create, opId: "look-rule", id: looks.id, rule: looks },
          ],
        };
        const introduced = await apply(introduce);
        expect(introduced).toMatchObject({
          status: "ready",
          commands: [
            { type: "world.space.create" },
            { type: "world.rule.put" },
            { type: "world.rule.put" },
          ],
        });
        const later = await applyBranchChangeset(
          runtime,
          branches,
          fixtureForkAuthor(owner, "later-space-request"),
          scope,
          {
            ...common,
            changesetId: "later-space",
            intentSummary: "Create another space on the branch.",
            requiredGrants: [{ grant: "world.author.spaces" }, { grant: "world.author.entities" }],
            operations: [
              space("later-space"),
              { opId: "herb", action: "remove", target: "entity", id: { id: "fixture.herb" } },
            ],
          },
          authoringCatalog,
        );
        if (!("commands" in later)) throw new Error("expected the later edit to apply");
        expect(later.status).toBe("ready");
        await settleAuthoringRules(owner, runtime, ctx);
        await owner.withSqlClient(async (db) => {
          const rows = await db.query(
            `SELECT f.timeline_id,f.trigger_command_id,f.disposition,e.event_id,e.command_id,
            (SELECT event_id FROM clockgrove.events trigger WHERE trigger.tenant_id=f.tenant_id AND trigger.command_id=f.trigger_command_id AND trigger.event_type='space.authored') AS trigger_event_id,
            e.partition_sequence::text,e.payload->'kernelEvent' AS event
          FROM clockgrove.rule_firings f LEFT JOIN clockgrove.events e ON (e.tenant_id,e.command_id)=(f.tenant_id,f.command_id)
          WHERE f.rule_id=$1`,
            [ruleId],
          );
          expect(rows.rows).toMatchObject([
            {
              timeline_id: scope.timelineId,
              trigger_command_id: later.commands[0]!.commandId,
              disposition: "committed",
            },
          ]);
          expect(decodeCanonicalNode((rows.rows[0] as { event: unknown }).event)).toMatchObject({
            type: "weather.changed",
            payload: { rainIntensity: 6700 },
          });
          const looked = await db.query(
            `SELECT f.disposition,f.trigger->'perceived'->>'characterId' AS who,s.event_type,s.command_id
             FROM clockgrove.rule_firings f JOIN clockgrove.events s ON s.event_id=f.trigger->'perceived'->>'eventId'
             WHERE f.rule_id='fixture.authored-look'`,
          );
          expect(looked.rows).toEqual([
            {
              disposition: "committed",
              who: "fixture.keeper",
              event_type: "object.retired",
              command_id: later.commands[1]!.commandId,
            },
          ]);
          const firing = rows.rows[0] as {
            event_id: string;
            trigger_event_id: string;
            command_id: string;
            partition_sequence: string;
          };
          const visible = await withClientTransaction(
            runtime,
            { authorization: author, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" },
            () =>
              readCausalWindow(
                runtime,
                scope,
                ctx.head.partitionId,
                firing.command_id,
                ctx.head.headSequence,
                firing.partition_sequence,
              ),
          );
          const facts = Array.from(visible?.values() ?? []);
          const trigger = facts.find(
            (row) =>
              row.source.commandId === later.commands[0]!.commandId &&
              row.identity.type === "space.authored",
          );
          const effect = facts.find((row) => row.source.eventId === firing.event_id);
          expect(trigger).toBeDefined();
          expect(effect?.source.parents).toContainEqual({
            relation: "command-cause",
            source: trigger!.identity,
          });
          const parentCommand =
            await owner.sql(`SELECT e.command_id FROM clockgrove.events e JOIN clockgrove.command_receipts r USING (tenant_id,command_id)
            WHERE e.timeline_id='${ctx.cut.manifest.parentTimelineId}' AND e.partition_id='${ctx.head.partitionId}'
              AND e.partition_sequence=${ctx.head.headSequence}`);
          const request = decodePreviewDecisionComparison({
            version: 1,
            ...owner.scope,
            section: "causal-events",
            changesetId: "later-space",
            previewTimelineId: scope.timelineId,
            controlTimelineId: ctx.cut.manifest.parentTimelineId,
            previewCommandId: firing.command_id,
            controlCommandId: parentCommand,
            through: ctx.cut.manifest.forkSimulationTime,
          });
          if (request.section !== "causal-events") throw new Error("expected causal comparison");
          const comparison = await withClientTransaction(
            runtime,
            { authorization: author, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" },
            () =>
              compareCausalEvents(
                runtime,
                request,
                ctx.head.partitionId,
                { start: ctx.head.headSequence, end: ctx.head.headSequence },
                { start: ctx.head.headSequence, end: firing.partition_sequence },
              ),
          );
          expect(comparison).toMatchObject({
            label: "consequence",
            section: "causal-events",
            status: "changed",
          });
          if (!("differences" in comparison)) throw new Error("causal comparison unavailable");
          expect(comparison.differences).toContainEqual(
            expect.objectContaining({
              change: "added",
              control: null,
              preview: {
                eventId: firing.trigger_event_id,
                commandId: later.commands[0]!.commandId,
                parents: [],
              },
            }),
          );
          expect(comparison.differences).toContainEqual(
            expect.objectContaining({
              change: "added",
              control: null,
              payloadChanged: null,
              identity: {
                type: "weather.changed",
                simulationTime: ctx.cut.manifest.forkSimulationTime,
                actorId: null,
                targetId: null,
                occurrence: 0,
              },
              preview: {
                eventId: firing.event_id,
                commandId: firing.command_id,
                parents: [
                  {
                    relation: "command-cause",
                    source: {
                      simulationTime: ctx.cut.manifest.forkSimulationTime,
                      type: "space.authored",
                      actorId: "principal-runtime",
                      targetId: null,
                      occurrence: 1,
                    },
                  },
                ],
              },
            }),
          );
        });

        const ruleEdit = (changesetId: string, operation: Record<string, unknown>) =>
          apply({
            changesetId,
            intentSummary: "Edit one weather rule.",
            requiredGrants: [{ grant: "world.author.rules" }],
            operations: [operation],
          });
        const installedId = "fixture.storm-watch";
        const update = {
          opId: "adjust",
          action: "update",
          target: "rule",
          id: { id: installedId },
          rule: { ...rule, id: installedId },
        };
        expect(await ruleEdit("update-storm", update)).toMatchObject({ status: "ready" });
        const changedBudget = { ...rule.budget, cooldownMs: 30_000n };
        expect(
          await ruleEdit("adjust-storm-again", {
            ...update,
            rule: { ...update.rule, budget: changedBudget },
          }),
        ).toMatchObject({ status: "ready" });

        const duplicate = () =>
          ruleEdit("second-rain-creation", {
            ...create,
            rule: { ...rule, budget: changedBudget },
          });
        const refused = await duplicate();
        expect(refused).toMatchObject({
          status: "apply_failed",
          commands: [
            {
              type: "world.rule.put",
              receipt: {
                status: "rejected",
                canonicalEventIds: [],
                result: { value: { status: "refused", refusal: { code: "invalid-input" } } },
              },
            },
          ],
        });
        expect(await duplicate()).toEqual(refused);
        if (!("commands" in introduced)) throw new Error("expected the original rule's receipts");
        expect(await apply(introduce)).toMatchObject({
          status: "ready",
          commands: introduced.commands,
        });
        const count = await owner.sql(`SELECT count(*) FROM clockgrove.events
          WHERE timeline_id='${scope.timelineId}' AND event_type='rule.authored' AND payload->>'ruleId'='${ruleId}'`);
        expect(count).toBe("1");
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
