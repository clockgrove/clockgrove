// test-tier: 2
// test-seconds: 25
// test-claim: Confirmed rule, schedule, policy and asset bindings use current live definitions,
//   fresh command receipts and stable promotion retries.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { decodeCanonicalNode } from "@clockgrove/application";
import { worldRuleCommandEffects } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  settleAuthoringRules,
} from "./world-owner/authoring.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

const rule = {
  schemaVersion: 1,
  id: "promotion.rule",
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
const cases = [
  {
    target: "rule",
    pack: "fixture/reference",
    grant: "rules",
    id: "promotion.rule",
    installed: "fixture.storm-watch",
    fields: { rule },
    updated: {
      rule: { ...rule, id: "fixture.storm-watch", budget: { ...rule.budget, cooldownMs: 30000n } },
    },
    commands: [{ type: "world.weather.set", version: 2 }],
  },
  {
    target: "schedule",
    pack: "fixture/reference+scheduled-offer",
    grant: "schedules",
    id: "promotion.schedule",
    installed: "fixture.daily-offer",
    fields: { everyMs: 500n, offsetMs: 50n, commandType: "resource.transfer", commandVersion: 1 },
    updated: { everyMs: 700n, offsetMs: 70n, commandType: "resource.transfer", commandVersion: 1 },
    commands: [{ type: "resource.transfer", version: 1 }],
  },
  {
    target: "policy-reference",
    pack: "fixture/reference+successor-disabled",
    grant: "policies",
    id: "lifecycle.successor",
    installed: "lifecycle.successor",
    fields: { policyRef: "fixture.preview-successor@1" },
    updated: { policyRef: "fixture.preview-successor@1" },
    commands: [],
  },
  {
    target: "policy-reference",
    pack: "fixture/reference+successor",
    grant: "policies",
    id: "lifecycle.successor",
    installed: "lifecycle.successor",
    fields: { policyRef: "fixture.preview-successor@1" },
    updated: { policyRef: "fixture.preview-successor@1" },
    commands: [],
  },
  {
    target: "asset-binding",
    pack: "fixture/reference+pond-stock",
    grant: "assets",
    id: "promotion.binding",
    installed: "promotion.binding",
    fields: { subjectId: { id: "fixture.household-water" }, assetId: "asset.pond-still" },
    updated: { subjectId: { id: "fixture.rule-tally" }, assetId: "asset.pond-still" },
    commands: [],
  },
] as const;

for (const entry of cases)
  it(
    `promotes ${entry.target} definitions in ${entry.pack} through fresh live commands and retains exact retries`,
    promotionJourney(
      entry.pack,
      `definition-${entry.target}`,
      async ({ owner, db, initial, live, state, rows }) => {
        const catalog = {
          ...initial.catalog,
          commands: [...entry.commands],
          commandEffects: worldRuleCommandEffects(),
        };
        for (const action of ["create", "update", "remove"] as const) {
          if (entry.pack === "fixture/reference+successor" && action === "create") continue;
          const ctx =
            action === "create"
              ? initial
              : await authoringFixture(owner, `${entry.target}-${action}`);
          const id = action === "create" ? entry.id : entry.installed;
          const operation = {
            opId: action,
            action,
            target: entry.target,
            ...(action === "create"
              ? { id, symbol: null, ...entry.fields }
              : action === "update"
                ? { id: { id }, ...entry.updated }
                : { id: { id } }),
          };
          const intent = authoringIntent(
            ctx.common,
            `${entry.target}-${action}`,
            [`world.author.${entry.grant}`],
            [operation],
          );
          const promotion = promotionCase(
            db,
            authoringBranches(db),
            promotionCreator(ctx.author),
            ctx.scope,
            intent,
            catalog,
            `${entry.target}-${action}`,
          );
          const type =
            entry.target === "rule" && action !== "remove"
              ? "world.rule.put"
              : `world.${entry.target}.${action}`;
          const applied = await promotion.apply(ctx.author);
          expectAppliedCommands(applied, type);
          const before = await rows(
            "SELECT event_id FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY journal_position",
            [ctx.scope.tenantId, live],
          );
          const display = await promotion.review();
          expect(display).toMatchObject({ status: "needs_confirmation" });
          if (!("operationsHash" in display)) throw new Error(display.status);
          if (action !== "create")
            expect(display.resolved).toContainEqual({ opId: action, reference: id });
          expect(await promotion.confirm("0".repeat(64))).toMatchObject({
            status: "needs_confirmation",
          });
          expect(
            await rows(
              "SELECT event_id FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY journal_position",
              [ctx.scope.tenantId, live],
            ),
          ).toEqual(before);
          const committed = await promotion.confirm(display.operationsHash);
          expect(committed).toMatchObject({ status: "committed" });
          expect(await promotion.confirm(display.operationsHash)).toEqual(committed);
          const events = await rows(
            "SELECT event_id,command_id,event_type,payload->'kernelEvent' AS event FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY journal_position",
            [ctx.scope.tenantId, live],
          );
          expect(events.slice(0, before.length).map(({ event_id }) => ({ event_id }))).toEqual(
            before,
          );
          const suffix = events.slice(before.length);
          if (!("commandId" in committed)) throw new Error(committed.status);
          expect(suffix.map((event) => event.event_id)).toEqual(committed.canonicalEventIds);
          expect(suffix).toHaveLength(1);
          expect(suffix[0]!.command_id).toBe(committed.commandId);
          expect(suffix[0]!.command_id).toMatch(/^trusted:promotion:[a-f0-9]{64}$/u);
          expect(
            await rows(
              "SELECT event_id FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 AND (event_id=$3 OR command_id=$4)",
              [
                ctx.scope.tenantId,
                ctx.scope.timelineId,
                suffix[0]!.event_id,
                suffix[0]!.command_id,
              ],
            ),
          ).toEqual([]);
          const receipt = await rows(
            "SELECT command_id,canonical_event_ids FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2",
            [ctx.scope.tenantId, suffix[0]!.command_id],
          );
          expect(receipt).toEqual([
            { command_id: suffix[0]!.command_id, canonical_event_ids: [suffix[0]!.event_id] },
          ]);
          const event = decodeCanonicalNode(
            suffix[0]!.event as Parameters<typeof decodeCanonicalNode>[0],
          );
          if (entry.target === "rule")
            expect(event).toMatchObject({
              type: "rule.authored",
              payload: {
                ruleId: id,
                rule: action === "remove" ? null : action === "create" ? rule : entry.updated.rule,
              },
            });
          if (entry.target === "schedule")
            expect(event).toMatchObject({
              type: "rule.authored",
              payload: {
                ruleId: id,
                rule:
                  action === "remove"
                    ? null
                    : {
                        trigger: {
                          kind: "schedule",
                          everyMs: action === "create" ? 500n : 700n,
                          offsetMs: action === "create" ? 50n : 70n,
                        },
                        intents: [{ commandType: "resource.transfer", commandVersion: 1 }],
                      },
              },
            });
          if (entry.target === "policy-reference")
            expect((await state(live)).successorPolicy).toEqual(
              action === "remove"
                ? null
                : { policyRef: "fixture.preview-successor@1", rule: "eldest-kin" },
            );
          if (entry.target === "asset-binding")
            expect((await state(live)).assetBindings).toEqual(
              action === "remove"
                ? []
                : [
                    {
                      bindingId: id,
                      assetId: "asset.pond-still",
                      subjectId:
                        action === "create" ? "fixture.household-water" : "fixture.rule-tally",
                    },
                  ],
            );
          await settleAuthoringRules(owner, db, {
            ...ctx,
            scope: { ...ctx.scope, timelineId: live },
          });
          const conflict = await promotion.review([], `${entry.target}-${action}-again`);
          if (action === "create" || action === "remove" || entry.target !== "policy-reference") {
            expect(conflict).toMatchObject({
              status: "needs_answers",
              questions: expect.arrayContaining([
                expect.objectContaining({
                  reference: id,
                  kind:
                    action === "create"
                      ? "occupancy"
                      : action === "remove"
                        ? "deleted_reference"
                        : "modified_reference",
                }),
              ]),
            });
          }
        }
      },
      { runtime: false },
    ),
    60_000,
  );

it(
  "reviews asset subjects and rule triggers created by earlier commands without treating them as deleted live references",
  promotionJourney(
    "fixture/reference+pond-stock",
    "definition-created-references",
    async ({ db, initial, live, state }) => {
      const intent = authoringIntent(
        initial.common,
        "created-references",
        ["assets", "entities", "resources", "rules", "spaces"].map(
          (name) => `world.author.${name}`,
        ),
        [
          {
            opId: "seed",
            action: "seed",
            kind: "resource",
            entityId: { id: "promotion.created-pond" },
            quantity: 500n,
          },
          {
            opId: "asset",
            action: "create",
            target: "asset-binding",
            id: "promotion.created-binding",
            symbol: null,
            subjectId: { id: "promotion.created-pond" },
            assetId: "asset.pond-still",
          },
          {
            opId: "rule",
            action: "create",
            target: "rule",
            id: rule.id,
            symbol: null,
            rule: {
              ...rule,
              trigger: {
                kind: "geofence",
                regionId: "promotion.created-area",
                objectId: "promotion.created-pond",
                transition: "entered",
              },
            },
          },
          {
            opId: "pond",
            action: "create",
            target: "entity",
            id: "promotion.created-pond",
            symbol: null,
            archetypeId: "fixture.water-source-kind@1",
            spaceId: { id: "promotion.created-area" },
            locationId: null,
          },
          {
            opId: "space",
            action: "create",
            target: "space",
            id: "promotion.created-area",
            symbol: null,
            region: {
              regionId: "promotion.created-area",
              version: 1,
              frameId: "frame-grove",
              frameVersion: 1,
              shape: { kind: "circle", center: [50n, 50n], radius: 10n },
            },
          },
        ],
      );
      const promotion = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(initial.author),
        initial.scope,
        intent,
        {
          ...initial.catalog,
          commands: [{ type: "world.weather.set", version: 2 }],
          commandEffects: worldRuleCommandEffects(),
        },
        "created-references",
      );
      expectAppliedCommands(
        await promotion.apply(initial.author),
        "world.space.create",
        "world.entity.create",
        "world.asset-binding.create",
        "world.rule.put",
        "world.resource.seed",
      );
      const before = await state(live);
      const display = await promotion.review();
      expect(display).toMatchObject({ status: "needs_confirmation", questions: [] });
      if (!("operationsHash" in display)) throw new Error(display.status);
      expect(display.resolved).toEqual([
        { opId: "space", reference: "frame-grove" },
        { opId: "pond", reference: "promotion.created-area" },
        { opId: "asset", reference: "promotion.created-pond" },
        { opId: "asset", reference: "asset.pond-still" },
        { opId: "rule", reference: "promotion.created-area" },
        { opId: "rule", reference: "promotion.created-pond" },
        { opId: "seed", reference: "promotion.created-pond" },
        { opId: "seed", reference: "fixture.household-water" },
      ]);
      expect(await promotion.confirm("0".repeat(64))).toMatchObject({
        status: "needs_confirmation",
      });
      expect(await state(live)).toEqual(before);
    },
    { runtime: false },
  ),
  60_000,
);

it(
  "asks about removing an effective installed policy even when its fork field was implicit",
  promotionJourney(
    "fixture/reference+successor",
    "installed-policy-conflict",
    async ({ owner, db, initial, live, state }) => {
      const { author, common, scope, catalog } = initial;
      expect((await state(live)).successorPolicy).toBeUndefined();
      const weather = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(author),
        scope,
        authoringIntent(
          common,
          "weather-under-installed-policy",
          ["world.author.resources"],
          [
            {
              opId: "rain",
              action: "seed",
              kind: "environment",
              field: "weather.rainIntensity",
              value: 2500,
            },
          ],
        ),
        catalog,
        "weather-under-installed-policy",
      );
      expectAppliedCommands(await weather.apply(author), "world.environment.seed");
      const removalAuthor = await authoringFixture(owner, "remove-installed-policy", initial.cut);
      const remove = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(removalAuthor.author),
        scope,
        authoringIntent(
          removalAuthor.common,
          "remove-installed-policy",
          ["world.author.policies"],
          [
            {
              opId: "remove",
              action: "remove",
              target: "policy-reference",
              id: { id: "lifecycle.successor" },
            },
          ],
        ),
        catalog,
        "remove-installed-policy",
      );
      expectAppliedCommands(
        await remove.apply(removalAuthor.author),
        "world.policy-reference.remove",
      );
      const display = await remove.review();
      if (!("operationsHash" in display)) throw new Error(display.status);
      expect(await remove.confirm(display.operationsHash)).toMatchObject({ status: "committed" });
      expect((await state(live)).successorPolicy).toBeNull();
      expect(await weather.review()).toMatchObject({
        status: "needs_answers",
        questions: [
          {
            kind: "rule_policy_incompatibility",
            opId: "rain",
            reference: "world.successorPolicy",
            before: { source: "installed" },
            current: null,
            choices: ["cancel_promotion"],
          },
        ],
      });
    },
    { runtime: false },
  ),
);
