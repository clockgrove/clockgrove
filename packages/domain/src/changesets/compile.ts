import {
  type AuthoringCommandType,
  authoringCommandType,
  CHANGESET_GRANTS,
  type ChangesetGrant,
  type ChangesetTarget,
} from "@clockgrove/contracts";
import {
  type ChangesetValidationInput,
  type NormalizedOperation,
  validateWorldChangeset,
} from "./validate.js";

export interface CompiledAuthoringCommand {
  readonly type: AuthoringCommandType;
  readonly version: 1;
  readonly grant: ChangesetGrant;
  readonly payload: NormalizedOperation & { readonly schemaVersion: 1 };
}

const applyPhase = {
  space: 0,
  portal: 1,
  entity: 2,
  component: 3,
  relationship: 4,
  "asset-binding": 5,
  "policy-reference": 6,
  rule: 7,
  schedule: 8,
  move: 9,
  seed: 10,
  remove: 11,
} as const satisfies Record<ChangesetTarget | "move" | "seed" | "remove", number>;

function phase(operation: NormalizedOperation): number {
  if (operation.action === "remove") return applyPhase.remove;
  return applyPhase["target" in operation ? operation.target : operation.action];
}

/** Preserve normalized identity. Stable ordering within each apply phase comes from validation. */
export function compileWorldChangeset(value: unknown, input: ChangesetValidationInput) {
  const result = validateWorldChangeset(value, input);
  if (result.status !== "applicable") return result;
  const commands = result.changeset.operations
    .toSorted((a, b) => phase(a) - phase(b))
    .map(
      (operation): CompiledAuthoringCommand =>
        Object.freeze({
          type: authoringCommandType(operation),
          version: 1,
          grant: CHANGESET_GRANTS["target" in operation ? operation.target : operation.action],
          payload: Object.freeze({ ...operation, schemaVersion: 1 as const }),
        }),
    );
  return Object.freeze({ ...result, commands: Object.freeze(commands) });
}
