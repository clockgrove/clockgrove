import type { PromotionReferenceQuestion } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect } from "vitest";
import { withClient } from "../world-fixture.js";
import { authoringFixture, authoringPhysicalState } from "./authoring.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./native-harness.js";

export function promotionRows(owner: NativeWorldOwner) {
  return (sql: string, values: readonly unknown[] = []) =>
    owner.withSqlClient(
      async (db) => (await db.query(sql, values)).rows as Record<string, unknown>[],
    );
}

async function promotionFixture(owner: NativeWorldOwner, db: PostgreSqlClient, forkName: string) {
  const initial = await authoringFixture(owner, forkName);
  return {
    owner,
    db,
    initial,
    live: initial.cut.manifest.parentTimelineId,
    state: (timeline: string) => authoringPhysicalState(owner, initial.scope, timeline),
    rows: promotionRows(owner),
  };
}

/**
 * A real fork and a separate runtime application connection under the named installed pack.
 * `runtime: false` is for journeys that send the native runtime nothing.
 */
export function promotionJourney(
  pack: string,
  forkName: string,
  exercise: (fixture: Awaited<ReturnType<typeof promotionFixture>>) => Promise<void>,
  { runtime = true } = {},
) {
  return () =>
    runNativeWorldOwnerJourney(
      pack,
      (owner) =>
        withClient(owner.fixture.environment, async (db) =>
          exercise(await promotionFixture(owner, db, forkName)),
        ),
      { modelRoutes: false, runtime },
    );
}

export function expectAppliedCommands(applied: unknown, ...types: string[]) {
  expect(applied).toMatchObject({
    status: "ready",
    commands: types.map((type) => ({ type, receipt: { status: "committed" } })),
  });
}

export function expectPromotionQuestion(
  result: { readonly status: string; readonly questions?: readonly PromotionReferenceQuestion[] },
  question: Partial<PromotionReferenceQuestion>,
) {
  expect(result).toMatchObject({ status: "needs_answers", questions: [question] });
  const actual = result.questions?.[0];
  if (!actual) throw new Error("Expected a promotion question");
  expect(actual).toHaveProperty("questionId");
  return actual;
}
