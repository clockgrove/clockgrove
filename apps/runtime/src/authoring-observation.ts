import { AuthorizationRefusedError } from "@clockgrove/application";
import type { AuthoringWorkflowRequest, AuthoringWorkflowView } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlAuthoringWorkflowStore, type PostgreSqlClient } from "@clockgrove/persistence";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

export async function readAuthoringWorkflow(
  client: PostgreSqlClient,
  input: AuthoringWorkflowRequest,
  context: TrustedExecutionContext,
): Promise<AuthoringWorkflowView> {
  assertWorldCommandContext(context, input, "runtime:world-author");
  let record;
  try {
    record = await new PostgreSqlAuthoringWorkflowStore(client).read(worldAuthorization(context), {
      tenantId: input.tenantId,
      applicationRunId: input.applicationRunId,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "authoring workflow not found")
      throw new AuthorizationRefusedError("workflow unavailable");
    throw error;
  }
  // Store keys are tenant/run; an author may hold grants in several worlds or timelines.
  if (record.worldId !== input.worldId || record.timelineId !== input.timelineId)
    throw new AuthorizationRefusedError("workflow scope refused");
  return {
    version: 1,
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
    snapshot: record.snapshot,
  };
}
