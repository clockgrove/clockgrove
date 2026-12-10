import {
  type ConsolidationPorts,
  type ConsolidationStepOutcome,
  failConsolidation,
  failIngestion,
  type GenesisBirth,
  type IngestionPorts,
  type IngestionStepOutcome,
  type IngestionWorkflowEnvelope,
  type ProvisionedWorld,
  type ProvisioningArtifact,
  type ProvisioningResourceKind,
  type ProvisionWorldRequest,
  provisionWorldToVerified,
  readyProvisionedWorld,
  runConsolidationStep,
  runIngestionStep,
  settleIngestion,
  type WorldGenesisPort,
  type WorldProvisioningPorts,
} from "@clockgrove/application";
import type {
  ConsolidationJobState,
  ConsolidationStep,
  IngestionState,
  IngestionStep,
  RunId,
} from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { createSimulatorPackPorts, seedGenesis } from "@clockgrove/simulator";
import {
  type ResourceEntry,
  validateWorldPack,
  type WorldPackLimits,
} from "@clockgrove/world-pack-sdk";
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
/** Provider integration placeholder; local authoring execution is AuthoringWorkflow.run. */
export class AuthoringWorkflowProviderShell extends WorkflowShell {
  protected override readonly workflowName = "AuthoringWorkflow";
}
export class AgentJobWorkflow extends WorkflowShell {
  protected override readonly workflowName = "AgentJobWorkflow";
}
export class TransferRecoveryWorkflow extends WorkflowShell {
  protected override readonly workflowName = "TransferRecoveryWorkflow";
}

/**
 * Seeds a pack's world birth, as the application's genesis port returns it. `packLimits` are the world
 * owner's raises of the pack size limits; the artifact must have been built with the same raises.
 */
export async function seedProvisioningBirth(
  artifact: ProvisioningArtifact,
  source: unknown,
  packLimits?: Partial<WorldPackLimits>,
): ReturnType<WorldGenesisPort["seed"]> {
  const hashPorts = {
    sha256: async (bytes: Uint8Array) => sha256Hex(bytes),
    ...(packLimits === undefined ? {} : { packLimits }),
  };
  const seeded = await seedGenesis({ artifact, source }, hashPorts);
  if (!seeded.ok) {
    const { code, path, message } = seeded.error;
    return {
      ok: false,
      refusal: { code, path, message },
      ...(seeded.defect === true ? { defect: true } : {}),
    };
  }
  const validated = await validateWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!validated.ok) throw new Error(`pack validation failed: ${validated.error.code}`);
  const pack = validated.value;
  // Both simulator and SDK validation have accepted this exact resource inventory.
  const { resources } = source as {
    readonly resources: Readonly<Record<string, Uint8Array>>;
  };
  const { bundle } = seeded.value;
  const kinds: readonly (readonly [ProvisioningResourceKind, readonly ResourceEntry[]])[] = [
    ["archetypes", pack.archetypes],
    ["traits", pack.traits],
    ["actors", pack.actors],
    ["policies", pack.policies],
    ["cognitiveSeeds", pack.cognitiveSeeds],
    ["spaces", pack.spaces],
    ["rules", pack.ruleEntries],
  ];
  const birth: GenesisBirth = {
    artifact,
    world: bundle.world,
    spaces: pack.spaces.map((space) => ({ spaceId: space.id, frameId: space.frame.frameId })),
    clock: pack.clockPolicy,
    cognitiveSeeds: pack.cognitiveSeeds,
    authoringDeclarations: { assets: pack.assets, components: pack.components },
    resources: kinds.flatMap(([kind, entries]) =>
      entries.map((entry) => {
        const bytes = resources[entry.path];
        if (bytes === undefined) throw new Error(`pack source lacks ${entry.path}`);
        return {
          kind,
          id: entry.id,
          version: entry.version,
          path: entry.path,
          sha256: entry.sha256,
          bytes,
        };
      }),
    ),
    genesisCommandId: bundle.genesisCommandId,
    seedCommands: bundle.seedCommands,
    events: bundle.events,
    schedules: bundle.schedules,
    state: bundle.state,
    randomState: bundle.randomState,
    expectedSeedProjectionHash: pack.expectedSeedProjectionHash,
  };
  return { ok: true, birth };
}
