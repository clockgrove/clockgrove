import { authoringCommandType, CHANGESET_GRANTS, type WorldChangeset } from "@clockgrove/contracts";
import { type ChangesetValidationInput, compileWorldChangeset } from "@clockgrove/domain";
import { buildWorldPack, validateWorldPack } from "./build.js";
import type { WorldPackArtifactRef, WorldPackPorts } from "./manifest/types.js";
import { planWorldPackMigration } from "./migrations.js";
import { deepFreeze } from "./validation/collections.js";

/** Compile only migration steps expressed as ordinary typed authoring commands. */
export async function compilePinnedWorldPackUpgrade(
  source: unknown,
  ports: WorldPackPorts,
  pinned: WorldPackArtifactRef,
  installed: WorldPackArtifactRef,
  declaration: Omit<WorldChangeset, "operations" | "requiredGrants">,
  input: ChangesetValidationInput,
) {
  let snapshot: unknown;
  try {
    snapshot = structuredClone(source);
  } catch {
    return { ok: false as const, error: "MALFORMED_SOURCE" as const };
  }
  const built = await buildWorldPack(snapshot, ports);
  if (!built.ok) return built;
  const actual = built.value.artifact;
  if (
    Object.keys(actual).some(
      (key) =>
        actual[key as keyof WorldPackArtifactRef] !== pinned[key as keyof WorldPackArtifactRef],
    )
  )
    return { ok: false as const, error: "ARTIFACT_PIN_MISMATCH" as const };
  if (installed.packId !== pinned.packId)
    return { ok: false as const, error: "PACK_ID_MISMATCH" as const };
  const validated = await validateWorldPack(snapshot, ports);
  if (!validated.ok) return validated;
  const migration = planWorldPackMigration(validated.value, installed.version, 0);
  if (!migration.ok) return migration;
  const operations: unknown[] = [];
  for (const step of migration.value) {
    const { schemaVersion, ...operation } = step.payload;
    if (schemaVersion !== 1 || step.version !== 1)
      return { ok: false as const, error: "UNSUPPORTED_MIGRATION_COMMAND" as const };
    operations.push(operation);
  }
  const grants = new Set<string>();
  for (const operation of operations) {
    const op = operation as Record<string, unknown>;
    const key = (op.target ?? op.action) as keyof typeof CHANGESET_GRANTS;
    if (CHANGESET_GRANTS[key]) grants.add(CHANGESET_GRANTS[key]);
  }
  const plan = compileWorldChangeset(
    { ...declaration, operations, requiredGrants: [...grants].sort().map((grant) => ({ grant })) },
    input,
  );
  if (plan.status !== "applicable") return { ok: false as const, error: plan };
  if (
    plan.commands.some(
      (command, index) => command.payload.opId !== (operations[index] as { opId: string }).opId,
    )
  )
    return { ok: false as const, error: "MIGRATION_ORDER_NOT_REPRESENTABLE" as const };
  for (let index = 0; index < operations.length; index++) {
    const step = migration.value[index]!;
    const operation = plan.changeset.operations.find(
      (op) => op.opId === (operations[index] as { opId: string }).opId,
    )!;
    if (step.type !== authoringCommandType(operation))
      return { ok: false as const, error: "UNSUPPORTED_MIGRATION_COMMAND" as const };
  }
  return {
    ok: true as const,
    value: deepFreeze({
      priorInstallation: { ...installed },
      artifact: { ...actual },
      migrationSteps: migration.value,
      ...plan,
    }),
  };
}
