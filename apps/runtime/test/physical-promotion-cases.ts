import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  settleAuthoringRules,
} from "./world-owner/authoring.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

const ref = (id: string) => ({ id });
const cases = [
  {
    pack: "fixture/reference+pond-stock",
    name: "entity",
    grant: "entities",
    operation: {
      action: "create",
      target: "entity",
      id: "promotion.water",
      symbol: null,
      archetypeId: "fixture.water-source-kind@1",
      spaceId: ref("snack-house"),
      locationId: null,
    },
  },
  {
    pack: "fixture/reference+containers",
    name: "component",
    grant: "entities",
    operation: {
      action: "create",
      target: "component",
      id: "promotion.voice",
      symbol: null,
      entityId: ref("fixture.herb"),
      componentType: "clockgrove.conversation-mode",
      componentVersion: 1,
      value: { mode: "canonical" },
    },
  },
  {
    pack: "fixture/reference+structural",
    name: "relationship",
    grant: "entities",
    operation: {
      action: "create",
      target: "relationship",
      id: "promotion.care",
      symbol: null,
      kind: "fixture.tends",
      fromId: ref("fixture.keeper"),
      toId: ref("fixture.dependent"),
    },
  },
  {
    pack: "fixture/reference+containers",
    name: "portal",
    grant: "spaces",
    operation: {
      action: "create",
      target: "portal",
      id: "promotion.gate",
      symbol: null,
      fromSpaceId: ref("den"),
      toSpaceId: ref("snack-house"),
    },
  },
  {
    pack: "fixture/reference",
    name: "space",
    grant: "spaces",
    operation: {
      action: "create",
      target: "space",
      id: "promotion.area",
      symbol: null,
      region: {
        regionId: "promotion.area",
        version: 1,
        frameId: "frame-grove",
        frameVersion: 1,
        shape: { kind: "circle", center: [50n, 50n], radius: 10n },
      },
    },
  },
] as const;
export function testPhysicalPromotion(...names: (typeof cases)[number]["name"][]) {
  for (const entry of cases.filter((entry) => names.includes(entry.name)))
    it(
      `promotes a confirmed ${entry.name} with distinct live updates, fresh receipts and stable retries`,
      promotionJourney(
        entry.pack,
        `${entry.name}-promotion`,
        async ({ owner, db, initial, live, state, rows }) => {
          const { author, scope, common, catalog } = initial;
          const intent = authoringIntent(
            common,
            `promote-${entry.name}`,
            [`world.author.${entry.grant}`],
            [{ opId: "physical", ...entry.operation }],
          );
          const promotion = promotionCase(
            db,
            authoringBranches(db),
            promotionCreator(author),
            scope,
            intent,
            catalog,
            `confirmed-${entry.name}`,
          );
          expectAppliedCommands(await promotion.apply(author), `world.${entry.name}.create`);
          const before = await state(live);
          let display = await promotion.review();
          expect(display).toMatchObject({ status: "needs_confirmation" });
          if (!("operationsHash" in display)) throw new Error(display.status);
          expect(await promotion.confirm("0".repeat(64))).not.toMatchObject({
            status: "committed",
          });
          expect(await state(live)).toEqual(before);
          expect(
            (
              await owner.submit({
                ...advanceCommand(owner.world, "head-after-display", 0n, null),
                type: "world.weather.set",
                payload: { schemaVersion: 2, rainIntensity: 6100 },
              })
            ).status,
          ).toBe(200);
          expect(await promotion.confirm(display.operationsHash)).toMatchObject({
            status: "needs_confirmation",
          });
          display = await promotion.review();
          if (!("operationsHash" in display)) throw new Error(display.status);
          const committed = await promotion.confirm(display.operationsHash);
          expect(committed, JSON.stringify(committed)).toMatchObject({ status: "committed" });
          expect(await promotion.confirm(display.operationsHash)).toEqual(committed);
          const receipts = await rows(
            "SELECT command_id FROM clockgrove.command_receipts WHERE tenant_id=$1 AND target_address->>'timelineId'=$2 AND command_id LIKE 'trusted:promotion:%'",
            [scope.tenantId, live],
          );
          expect(receipts).toHaveLength(1);
          const branch = await rows(
            "SELECT command_id FROM clockgrove.command_receipts WHERE tenant_id=$1 AND target_address->>'timelineId'=$2 AND command_id=$3",
            [scope.tenantId, scope.timelineId, receipts[0]!.command_id],
          );
          expect(branch).toEqual([]);
          expect(await state(live)).not.toEqual(before);
          await settleAuthoringRules(owner, db, {
            ...initial,
            scope: { ...scope, timelineId: live },
          });
          expect(await promotion.review([], "collision")).toMatchObject({
            status: "needs_answers",
            questions: expect.arrayContaining([
              {
                kind: "occupancy",
                reference: entry.operation.id,
                opId: "physical",
                choices: ["cancel_promotion"],
                questionId: expect.any(String),
                before: null,
                current: expect.any(Object),
              },
            ]),
          });
          // Each CRUD successor gets its own pinned branch cut and confirmation.
          for (const action of ["update", "remove"] as const) {
            const next = await authoringFixture(owner, `${entry.name}-${action}`);
            const { symbol: _symbol, ...fields } = entry.operation;
            const updates = {
              entity: { archetypeId: "fixture.food-source-kind@1" },
              component: { value: { mode: "cognitive" } },
              relationship: { fromId: ref("fixture.dependent"), toId: ref("fixture.keeper") },
              portal: { fromSpaceId: ref("snack-house"), toSpaceId: ref("den") },
              space: {
                region: {
                  ...cases[4].operation.region,
                  shape: { kind: "circle", center: [60n, 60n], radius: 12n },
                },
              },
            };
            const operation =
              action === "remove"
                ? { opId: action, action, target: entry.name, id: ref(entry.operation.id) }
                : {
                    ...fields,
                    ...updates[entry.name],
                    opId: action,
                    action,
                    id: ref(entry.operation.id),
                  };
            const proposal = authoringIntent(
              next.common,
              `${entry.name}-${action}`,
              [`world.author.${entry.grant}`],
              [operation],
            );
            const attempt = promotionCase(
              db,
              authoringBranches(db),
              promotionCreator(next.author),
              next.scope,
              proposal,
              next.catalog,
              `${entry.name}-${action}`,
            );
            expectAppliedCommands(
              await attempt.apply(next.author),
              `world.${entry.name}.${action}`,
            );
            const reviewed = await attempt.review();
            if (!("operationsHash" in reviewed)) throw new Error(reviewed.status);
            expect(await attempt.confirm(reviewed.operationsHash)).toMatchObject({
              status: "committed",
            });
            if (action === "update") {
              const result = await state(live);
              const entity = result.entities.find((e) => e.objectId === entry.operation.id);
              if (entry.name === "entity")
                expect(entity).toMatchObject({
                  archetypeId: "fixture.food-source-kind@1",
                });
              if (entry.name === "component")
                expect(
                  result.entities.find((e) => e.objectId === "fixture.herb")?.conversationMode,
                ).toBe("cognitive");
              if (entry.name === "relationship")
                expect(result.structuralRelationships).toContainEqual({
                  id: "promotion.care",
                  kind: "fixture.tends",
                  fromId: "fixture.dependent",
                  toId: "fixture.keeper",
                });
              if (entry.name === "portal")
                expect(entity?.portal).toMatchObject({
                  endpoints: [
                    { kind: "region", regionId: "snack-house" },
                    { kind: "region", regionId: "den" },
                  ],
                });
              if (entry.name === "space")
                expect(
                  result.spatialRegions?.find((r) => r.regionId === "promotion.area")?.shape,
                ).toEqual({ kind: "circle", center: [60n, 60n], radius: 12n });
            }
            await settleAuthoringRules(owner, db, {
              ...next,
              scope: { ...next.scope, timelineId: live },
            });
            if (action === "update")
              expect(await attempt.review([], `${entry.name}-modified`)).toMatchObject({
                status: "needs_answers",
                questions: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "modified_reference",
                    reference: entry.operation.id,
                    opId: "update",
                    choices: ["apply_proposed", "cancel_promotion"],
                  }),
                ]),
              });
            if (action === "remove")
              expect(await attempt.review([], `${entry.name}-deleted`)).toMatchObject({
                status: "needs_answers",
                questions: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "deleted_reference",
                    reference: entry.operation.id,
                    opId: "remove",
                    current: null,
                    choices: ["cancel_promotion"],
                  }),
                ]),
              });
          }
        },
      ),
      60_000,
    );
}
