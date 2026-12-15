import { type AuthoringWorkflowRequest, decodeOpaqueId } from "@clockgrove/contracts";
import type { WorkflowBinding } from "./cloudflare-entry.js";
import { stableWorkflowInstanceId } from "./routing.js";

export interface AuthoringWorkflowBinding {
  createBatch(
    inputs: readonly { id: string; params: AuthoringWorkflowRequest }[],
  ): Promise<readonly unknown[]>;
  get(id: string): Promise<{
    status(): Promise<{ status: string }>;
    sendEvent(event: { type: "resume"; payload: string }): Promise<void>;
  }>;
}

/** A resume can signal only the instance already created for this tenant and run. */
export async function dispatchAuthoringWorkflow(
  binding: AuthoringWorkflowBinding | WorkflowBinding,
  request: AuthoringWorkflowRequest,
  mode: "start" | "resume",
  release: boolean,
) {
  if (!("get" in binding)) throw new Error("authoring delivery unavailable");
  const id = await stableWorkflowInstanceId(
    "AuthoringWorkflow",
    decodeOpaqueId(JSON.stringify([request.tenantId, request.applicationRunId]), "RunId"),
  );
  if (mode === "start") await binding.createBatch([{ id, params: request }]);
  const instance = await binding.get(id);
  const { status } = await instance.status();
  if (mode === "resume" && release && (status === "waiting" || status === "running"))
    await instance.sendEvent({ type: "resume", payload: request.applicationRunId });
  return status;
}
