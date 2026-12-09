import type { BranchChangesetCatalog, RuntimeAuthorizationScope } from "@clockgrove/application";
import type { PromotionAnswer } from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import type { PostgreSqlBranchTimelines, PostgreSqlClient } from "@clockgrove/persistence";
import { applyBranchChangeset } from "../../src/branch-changesets.js";
import { commitPhysicalPromotion, reviewPhysicalPromotion } from "../../src/transfer-promotion.js";

export const confirmPromotion = (operationsHash: string) => ({
  decision: "confirm" as const,
  operationsHash,
});

export function promotionCreator(author: TrustedExecutionContext, ceiling = author.privacyCeiling) {
  return constructTrustedExecutionContext({
    ...author,
    grants: [...author.grants, "runtime:world-command"],
    privacyCeiling: ceiling,
  });
}
export function promotionCase(
  db: PostgreSqlClient,
  branches: PostgreSqlBranchTimelines,
  creator: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  intent: unknown,
  catalog: BranchChangesetCatalog,
  id: string,
) {
  const args = [db, branches, creator, scope, intent, catalog] as const;
  const review = (answers: readonly PromotionAnswer[] = [], promotionId = id) =>
    reviewPhysicalPromotion(...args, promotionId, answers);
  const confirm = (
    operationsHash: string,
    answers: readonly PromotionAnswer[] = [],
    promotionId = id,
  ) => commitPhysicalPromotion(...args, promotionId, answers, confirmPromotion(operationsHash));
  const apply = (author: TrustedExecutionContext) =>
    applyBranchChangeset(db, branches, author, scope, intent, catalog);
  return { apply, review, confirm };
}
