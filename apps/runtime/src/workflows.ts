import {
  type ConsolidationPorts,
  type ConsolidationStepOutcome,
  failConsolidation,
  failIngestion,
  type IngestionPorts,
  type IngestionStepOutcome,
  type IngestionWorkflowEnvelope,
  type ProvisionedWorld,
  type ProvisionWorldRequest,
  provisionWorldToVerified,
  readyProvisionedWorld,
  runConsolidationStep,
  runIngestionStep,
  settleIngestion,
  type WorldProvisioningPorts,
} from "@clockgrove/application";
import type {
  ConsolidationJobState,
  ConsolidationStep,
  IngestionState,
  IngestionStep,
  RunId,
} from "@clockgrove/contracts";
import { resumeAuthoringPrelude, resumeAuthoringWorkflow } from "./authoring-workflow.js";
import {
  decideNativeAuthoringWorkflow,
  runNativeAuthoringWorkflow,
} from "./authoring-workflow-effects.js";
import type { ConsolidationWorkflowEnvelope } from "./consolidation.js";
import { stableWorkflowInstanceId } from "./routing.js";

export interface WorkflowShellInput<TPayload = unknown> {
  readonly applicationRunId: RunId;
  readonly payload: TPayload;
}

export interface WorkflowShellResult {
  readonly instanceId: string;
  readonly disposition: "shell-only";
}

abstract class WorkflowShell {
  protected abstract readonly workflowName: string;

  async run(input: WorkflowShellInput): Promise<WorkflowShellResult> {
    return {
      instanceId: await stableWorkflowInstanceId(this.workflowName, input.applicationRunId),
      disposition: "shell-only",
    };
  }
}

export class WorldProvisioningWorkflow {
  run(request: ProvisionWorldRequest, ports: WorldProvisioningPorts): Promise<void> {
    return provisionWorldToVerified(request, ports);
  }
}

export class WorldReadinessWorkflow {
  run(request: ProvisionWorldRequest, ports: WorldProvisioningPorts): Promise<ProvisionedWorld> {
    return readyProvisionedWorld(request, ports);
  }
}
export class WorldPackUpgradeWorkflow extends WorkflowShell {
  protected override readonly workflowName = "WorldPackUpgradeWorkflow";
}
/** One ingestion step per call; the Workflow adapter owns retries and the `failed` write. */
export class IngestionWorkflow {
  step(envelope: IngestionWorkflowEnvelope, ports: IngestionPorts): Promise<IngestionStepOutcome> {
    return runIngestionStep(envelope, ports);
  }

  fail(
    envelope: IngestionWorkflowEnvelope,
    ports: IngestionPorts,
    step: IngestionStep,
  ): Promise<IngestionState> {
    return failIngestion(envelope, ports, step);
  }

  /** The step every run ends with: due ends (deletion, supersession, retirement) and erasure. */
  settle(envelope: IngestionWorkflowEnvelope, ports: IngestionPorts): Promise<IngestionState> {
    return settleIngestion(envelope, ports);
  }
}
/** One canonical step per attempt, with the native adapter responsible for workflow retries. */
export class ConsolidationWorkflow {
  step(
    envelope: ConsolidationWorkflowEnvelope,
    ports: ConsolidationPorts,
    step: ConsolidationStep,
  ): Promise<ConsolidationStepOutcome> {
    return runConsolidationStep(ports, envelope, envelope.consolidationId, step);
  }

  fail(
    envelope: ConsolidationWorkflowEnvelope,
    ports: Pick<ConsolidationPorts, "store">,
    step: ConsolidationStep,
  ): Promise<ConsolidationJobState> {
    return failConsolidation(
      ports,
      envelope,
      envelope.consolidationId,
      step,
      "consolidation-step-exhausted",
    );
  }
}
export class AuthoringWorkflow {
  decide(...args: Parameters<typeof decideNativeAuthoringWorkflow>) {
    return decideNativeAuthoringWorkflow(...args);
  }
  run(...args: Parameters<typeof runNativeAuthoringWorkflow>) {
    return runNativeAuthoringWorkflow(...args);
  }
  resume(...args: Parameters<typeof resumeAuthoringWorkflow>) {
    return resumeAuthoringWorkflow(...args);
  }
  /** The native adapter resumes the durable prelude one revision at a time. */
  step(...args: Parameters<typeof resumeAuthoringPrelude>) {
    return resumeAuthoringPrelude(...args);
  }
}
/** Stable shell identity retained for deployment compatibility checks. */
export class AuthoringWorkflowProviderShell extends WorkflowShell {
  protected override readonly workflowName = "AuthoringWorkflow";
}
export class AgentJobWorkflow extends WorkflowShell {
  protected override readonly workflowName = "AgentJobWorkflow";
}
export class TransferRecoveryWorkflow extends WorkflowShell {
  protected override readonly workflowName = "TransferRecoveryWorkflow";
}
