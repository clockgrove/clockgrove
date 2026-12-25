// world.ts binds these when it loads, so a handler can run a command inside its own without importing world.ts.
import type {
  ContainmentCommandType,
  MovementCommandType,
  PortalCommandType,
  WorldBehaviorPolicy,
  WorldCommandType,
  WorldEvent,
  WorldState,
} from "@clockgrove/domain";
import type { ExecuteOptions, Kernel } from "../execute/executor.js";
import type { Refusal } from "../execute/refusal.js";
import type {
  AuthoringKernelInput,
  ContainmentKernelInput,
  DemonstrateKernelInput,
  LeadKernelInput,
  MovementKernelInput,
  PortalKernelInput,
  TeachKernelInput,
  TellKernelInput,
  WorldHandlerExtra,
  WorldKernelInput,
  WorldKernelOutcome,
  WorldSemanticEvent,
} from "./input.js";

export type WorldKernel = Kernel<WorldState, WorldKernelInput, WorldEvent, WorldHandlerExtra>;

export type WorldKernelCreation =
  | Readonly<{ ok: true; kernel: WorldKernel }>
  | Readonly<{ ok: false; error: Refusal }>;

interface NestedWorld {
  readonly kernel: () => WorldKernelCreation;
  readonly executeWorldKernel: (
    candidate:
      | WorldKernelInput
      | AuthoringKernelInput
      | ContainmentKernelInput
      | MovementKernelInput
      | PortalKernelInput
      | TellKernelInput
      | TeachKernelInput
      | LeadKernelInput
      | DemonstrateKernelInput,
    options?: ExecuteOptions<WorldState>,
  ) => WorldKernelOutcome;
  readonly checkWorldInvariants: (
    initial: WorldState,
    final: WorldState,
    events: readonly WorldSemanticEvent[],
    commandType?:
      | WorldCommandType
      | ContainmentCommandType
      | MovementCommandType
      | PortalCommandType,
    policy?: WorldBehaviorPolicy,
    payload?: unknown,
  ) => Refusal | undefined;
  readonly worldRegistryIdentity: () => Readonly<{
    commands: readonly (readonly [string, number])[];
  }>;
}

let world: NestedWorld;

export function bindNestedWorld(bound: NestedWorld): void {
  world = bound;
}

export const worldKernel: NestedWorld["kernel"] = () => world.kernel();
export const executeWorldKernel: NestedWorld["executeWorldKernel"] = (...args) =>
  world.executeWorldKernel(...args);
export const checkWorldInvariants: NestedWorld["checkWorldInvariants"] = (...args) =>
  world.checkWorldInvariants(...args);
export const worldRegistryIdentity: NestedWorld["worldRegistryIdentity"] = () =>
  world.worldRegistryIdentity();
