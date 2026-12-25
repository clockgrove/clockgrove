// test-tier: 2
// test-seconds: 17
// test-claim: Confirmed portal, space and movement operations commit fresh live commands and
//   recover exact retries
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { expect, it } from "vitest";
import { testPhysicalPromotion } from "./physical-promotion-cases.js";
import {
  authoringBranches,
  authoringIntent,
  settleAuthoringRules,
} from "./world-owner/authoring.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

const ref = (id: string) => ({ id });

testPhysicalPromotion("portal", "space");

it(
  "promotes an answered move against the current live placement",
  promotionJourney(
    "fixture/reference",
    "move-promotion",
    async ({ owner, db, initial, live, state }) => {
      const { author, scope, common, catalog } = initial;
      const operation = {
        opId: "move",
        action: "move",
        entityId: ref("fixture.dependent"),
        toSpaceId: ref("fixture.neighborhood"),
        toLocationId: ref("fixture.den"),
        occupancy: "carry",
      };
      const intent = authoringIntent(
        common,
        "move-dependent",
        ["world.author.entities"],
        [operation],
      );
      const promotion = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(author),
        scope,
        intent,
        catalog,
        "move-live",
      );
      expectAppliedCommands(await promotion.apply(author), "world.space.move");
      const display = await promotion.review();
      if (!("operationsHash" in display)) throw new Error(display.status);
      expect(await promotion.confirm(display.operationsHash)).toMatchObject({
        status: "committed",
      });
      expect(
        (await state(live)).entities.find((e) => e.objectId === "fixture.dependent"),
      ).toMatchObject({ locationId: "fixture.den" });
      expect(await promotion.confirm(display.operationsHash)).toMatchObject({
        status: "committed",
      });
      await settleAuthoringRules(owner, db, { ...initial, scope: { ...scope, timelineId: live } });
      const changed = await promotion.review([], "moved-again");
      expect(changed).toMatchObject({
        status: "needs_answers",
        questions: expect.arrayContaining([
          expect.objectContaining({
            kind: "moved_reference",
            reference: "fixture.dependent",
            opId: "move",
          }),
        ]),
      });
    },
  ),
);
