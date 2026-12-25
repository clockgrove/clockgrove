import {
  CONFRONTATION_COMMAND_DEFINITIONS,
  confrontationRefusal,
  decodeConfrontationPayload,
  planConfrontation,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import type { RegistrationResult } from "../execute/refusal.js";
import { reduceOnce, WORLD_OWNER } from "../reducers/world.js";
import { confrontationScope } from "../scopes.js";
import type { WorldCheckRegistry, WorldInvariantSubject, WorldPrecondition } from "./checks.js";
import { executing } from "./executing.js";
import type { WorldCommandRegistry } from "./input.js";
import { immediateCommandResult, physicalEmitter } from "./results.js";

export function registerConfrontations(
  commands: WorldCommandRegistry,
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  for (const { type, version } of CONFRONTATION_COMMAND_DEFINITIONS) {
    const registration = commands.register({
      type,
      version,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: confrontationScope,
      validatePayload: (value) => {
        decodeConfrontationPayload(type, value);
      },
      handler: (context) => {
        physicalEmitter(context)(
          planConfrontation(
            context.state,
            context.input.pack.pack.policy,
            type,
            decodeConfrontationPayload(type, context.payload),
            context.input.attribution.effectiveActorId,
          ),
        );
        return immediateCommandResult(context);
      },
    });
    const present = preconditions.register({
      name: `confrontation.allowed.${type}`,
      version: 1,
      commands: [type],
      check: ({ state, input, payload }) => {
        try {
          planConfrontation(
            state,
            input.pack.pack.policy,
            type,
            decodeConfrontationPayload(type, payload),
            input.attribution.effectiveActorId,
          );
        } catch (error) {
          return confrontationRefusal(error) ?? "payload";
        }
        return undefined;
      },
    });
    const scope = invariants.register({
      name: `confrontation.scope.${type}`,
      version: 1,
      commands: [type],
      check: ({ initial, state, events, payload }) => {
        if (!executing.policy || events.length !== 1) return "events";
        const actual = events[0]!;
        const expected = planConfrontation(
          initial,
          executing.policy,
          type,
          decodeConfrontationPayload(type, payload),
          actual.attribution.effectiveActorId,
        );
        if (
          actual.type !== expected.type ||
          canonicalSerialize(actual.payload) !== canonicalSerialize(expected.payload)
        )
          return "events[0]";
        if (actual.simulationTime !== initial.simulationTime) return "events[0].simulationTime";
        const final = reduceOnce(initial, actual);
        return canonicalSerialize(final) === canonicalSerialize(state) ? undefined : "state";
      },
    });
    for (const result of [registration, present, scope]) if (!result.ok) return result;
  }
  return { ok: true };
}
