// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7.5
// test-claim: Answered creator changes enable, update or disable the preview successor reference
//   without changing the live world
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/branch-authored-successor.journey.postgres.test.ts";
it.each([
  ["create", "fixture/reference+successor-disabled"],
  ["update", "fixture/reference+successor"],
] as const)(
  "%s a successor reference only after the author answers",
  async (action, pack) => {
    if (!isNativeWorldOwnerChild())
      return runNativeWorldOwnerProcess(file, pack, {
        testNamePattern: `${action} a successor reference`,
      });
    await withNativeWorldOwner(
      async (owner) => {
        const { common, catalog, cut, scope, author } = await authoringFixture(
          owner,
          "policy-author",
        );
        const live = () => authoringPhysicalState(owner, scope, cut.manifest.parentTimelineId);
        const original = await live();
        const historyHead = await owner.sql("SELECT max(journal_position) FROM clockgrove.events");
        const history = () =>
          owner.sql(`SELECT json_agg(row_to_json(e) ORDER BY journal_position)::text
          FROM clockgrove.events e WHERE journal_position<=${historyHead}`);
        const historicalBytes = await history();
        const policyRef = "fixture.preview-successor@1";
        const question = {
          id: "scope",
          text: "Which deaths does the rule cover?",
          options: [
            { id: "future-only", label: "Future deaths" },
            { id: "all", label: "All deaths" },
          ],
        };
        await withClient(owner.fixture.environment, async (client) => {
          const branches = authoringBranches(client);
          const slot = "lifecycle.successor";
          const apply = (
            answer: { optionId: string; note: null } | null,
            selected = policyRef,
            remove = false,
          ) =>
            applyBranchChangeset(
              client,
              branches,
              remove ? fixtureForkAuthor(owner, "remove-succession") : author,
              scope,
              {
                ...common,
                changesetId: remove ? "remove-succession" : "succession",
                intentSummary: "Change the successor rule for future deaths.",
                questions: [{ ...question, answer }],
                requiredGrants: [{ grant: "world.author.policies" }],
                operations: [
                  {
                    opId: "successor",
                    target: "policy-reference",
                    ...(remove
                      ? { action: "remove", id: { id: slot } }
                      : {
                          action,
                          policyRef: selected,
                          ...(action === "create"
                            ? { id: slot, symbol: null }
                            : { id: { id: slot } }),
                        }),
                  },
                ],
              },
              catalog,
            );
          expect(await apply(null)).toMatchObject({ status: "needs_answers" });
          const answer = { optionId: "future-only", note: null };
          expect(await apply(answer, "fixture.clock@1")).toMatchObject({
            status: "refused",
            refusals: [{ code: "unknown_policy", path: "changeset.operations[0].policyRef" }],
          });
          const result = await apply(answer);
          expect(result).toMatchObject({
            status: "ready",
            commands: [
              { type: `world.policy-reference.${action}`, receipt: { status: "committed" } },
            ],
          });
          expect(await apply(answer)).toEqual(result);
          expect(
            (await authoringPhysicalState(owner, scope, scope.timelineId)).successorPolicy,
          ).toEqual({ policyRef, rule: "eldest-kin" });
          if (action === "update") {
            const removed = await apply(answer, policyRef, true);
            expect(removed).toMatchObject({
              status: "ready",
              commands: [
                { type: "world.policy-reference.remove", receipt: { status: "committed" } },
              ],
            });
            expect(await apply(answer, policyRef, true)).toEqual(removed);
            expect(
              (await authoringPhysicalState(owner, scope, scope.timelineId)).successorPolicy,
            ).toBeNull();
          }
          expect(await live()).toEqual(original);
          expect(await history()).toBe(historicalBytes);
        });
      },
      { modelRoutes: false },
    );
  },
  180_000,
);
