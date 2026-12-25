import {
  type ArtifactStore,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
} from "@clockgrove/application";
import type {
  DecisionCognitionRequest,
  DecisionCognitionView,
  PrincipalId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  DecisionNotFoundError,
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlDecisionCognitionReader,
  PostgreSqlInspectorAudit,
} from "@clockgrove/persistence";
import { INSPECT_GRANT } from "./inspector.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

export { DecisionNotFoundError };

/** What a caller without `private_cognition` is answered: nothing else, no ID, payload or count. */
const WITHHELD: DecisionCognitionView = Object.freeze({ version: 1, status: "withheld" });

/**
 * The decision-cognition inspector (issue 499): one routine decision's chain from the belief
 * revisions it read, or from the one an act was done on, back to the perceptions and world events behind them. It is checked and audited
 * as the causal inspector is: `runtime:world-inspect` and membership of the scope, else 403 and a
 * `deny` row; then one admission under the inspector rate limit and one `allow` row, subject
 * `decision-cognition`. Without `private_cognition` in the ceiling it answers `withheld`, reads
 * nothing and records the reason `withheld`, so a refused disclosure is told apart from a served
 * chain. It only reads.
 */
export class PostgreSqlDecisionCognitionInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  private readonly reader: PostgreSqlDecisionCognitionReader;
  constructor(
    client: PostgreSqlClient,
    artifacts?: ArtifactStore | (() => Promise<ArtifactStore>),
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
    this.reader = new PostgreSqlDecisionCognitionReader(client, artifacts);
  }

  async inspect(
    input: DecisionCognitionRequest,
    context: TrustedExecutionContext,
  ): Promise<DecisionCognitionView> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      if (!authorization.privacyCeiling.allowedCategories.includes("private_cognition")) {
        reasonCode = "withheld";
        return WITHHELD;
      }
      const view =
        input.runId !== undefined
          ? await this.reader.runPage(authorization, input.scope, input.runId, input.page)
          : input.eventId !== undefined
            ? await this.reader.actPage(authorization, input.scope, input.eventId, input.page)
            : await this.reader.page(
                authorization,
                input.scope,
                input.commandId,
                input.draftIndex,
                input.page,
              );
      reasonCode = "served";
      return view;
    } catch (error) {
      if (error instanceof DecisionNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, access(input, "allow", reasonCode));
    }
  }

  /** Records a refused access under the requested tenant, whether or not the principal is a member. */
  deny(
    input: DecisionCognitionRequest,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      access(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }
}

function access(
  input: DecisionCognitionRequest,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return {
    subject: "decision-cognition",
    entryId: input.runId ?? input.eventId ?? JSON.stringify([input.commandId, input.draftIndex]),
    worldId,
    timelineId,
    spaceId,
    decision,
    reasonCode,
  };
}
