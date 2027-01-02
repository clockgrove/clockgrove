// Changeset operations name author-only commands. Actor capabilities and rule intents have a
// separate catalog, even when the kernel supports both kinds.
import { CHANGESET_TARGETS, type ChangesetOperation, type ChangesetTarget } from "./changesets.js";

function crud<T extends ChangesetTarget>(target: T) {
  return Object.freeze({
    create: `world.${target}.create` as const,
    update: `world.${target}.update` as const,
    remove: `world.${target}.remove` as const,
  });
}

const commandNames = {
  entity: crud("entity"),
  component: crud("component"),
  relationship: crud("relationship"),
  rule: { create: "world.rule.put", update: "world.rule.put", remove: "world.rule.remove" },
  schedule: crud("schedule"),
  space: crud("space"),
  portal: crud("portal"),
  "asset-binding": crud("asset-binding"),
  "policy-reference": crud("policy-reference"),
} as const satisfies Record<ChangesetTarget, Record<"create" | "update" | "remove", string>>;

export function authoringCommandType(operation: ChangesetOperation) {
  if (operation.action === "move") return "world.space.move";
  if (operation.action === "seed") return `world.${operation.kind}.seed` as const;
  return commandNames[operation.target][operation.action];
}

export type AuthoringCommandType = ReturnType<typeof authoringCommandType>;

const names: ReadonlySet<string> = new Set([
  ...CHANGESET_TARGETS.flatMap((target) => Object.values(commandNames[target])),
  "world.space.move",
  "world.resource.seed",
  "world.environment.seed",
]);

export const AUTHORING_COMMAND_DEFINITIONS = Object.freeze(
  [...names].map((type) => Object.freeze({ type, version: 1 as const })),
);

export function isAuthoringCommandType(type: string): boolean {
  return names.has(type);
}
