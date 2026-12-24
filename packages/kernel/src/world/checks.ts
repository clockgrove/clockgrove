import type { WorldEvent, WorldState } from "@clockgrove/domain";
import { type RegistrationResult, registrationRefusal } from "../execute/refusal.js";
import {
  CheckRegistry,
  type InvariantContext,
  type NamedCheck,
  type PreconditionContext,
} from "../execute/registry.js";
import type { WorldCommandPayload, WorldKernelInput } from "./input.js";

/**
 * The world time a moving command may pass (`movement.passed-time@2`): at most one decision interval
 * of the world policy, and no more events or decisions than one `world.advance` call.
 */
export const PASSED_TIME_CHECK = "movement.passed-time";
export const PASSED_TIME_VERSION = 2;

export const ENVIRONMENT_CHECK = "environment.state-matches-policy";
export const ECOLOGY_CHECK = "ecology.state-matches-policy";
export const SURFACE_CHECK = "surface.state-matches-policy";
export const WELLBEING_CHECK = "wellbeing.state-matches-policy";
export const LIFECYCLE_CHECK = "lifecycle.state-matches-policy";
export const FIRST_DUE_CHECK = "world.decision.first-due";

export type WorldPrecondition = PreconditionContext<WorldState, WorldKernelInput>;
export type WorldInvariantSubject = InvariantContext<WorldState, WorldEvent> & {
  readonly state: WorldState;
};

export function worldPayload(context: WorldPrecondition): WorldCommandPayload {
  return context.payload as WorldCommandPayload;
}

/**
 * A world check. One not tied to commands checks a whole state, as `checkWholeWorld` runs it, so it
 * says whether it reads the pack's behaviour policy (`readsPolicy`): a world with no policy runs
 * those that do not (`worldStateChecks({ policyFree: true })`).
 */
type WorldCheck<TSubject> = NamedCheck<TSubject> &
  (
    | { readonly commands: readonly string[]; readonly readsPolicy?: undefined }
    | { readonly commands?: undefined; readonly readsPolicy: boolean }
  );

/** The world kernel's checks: it refuses a check not tied to commands that leaves out `readsPolicy`. */
export class WorldCheckRegistry<TSubject> extends CheckRegistry<TSubject> {
  override register(check: WorldCheck<TSubject>): RegistrationResult {
    const candidate = check as Partial<NamedCheck<TSubject>> | null;
    if (
      candidate !== null &&
      typeof candidate === "object" &&
      candidate.commands === undefined &&
      typeof candidate.readsPolicy !== "boolean"
    )
      return registrationRefusal("missing-registration-part", "check.readsPolicy");
    return super.register(check);
  }
}
