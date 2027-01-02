import { CHANGESET_SCHEMA_VERSION } from "@clockgrove/contracts";
import { type ChangesetValidationInput, validateWorldChangeset } from "@clockgrove/domain";
import type { WorldPackArtifactRef } from "./manifest/types.js";
import { cloneData, deepFreeze } from "./validation/collections.js";

export interface FragmentExportMetadata {
  readonly dependencies: readonly WorldPackArtifactRef[];
  readonly license: string;
  readonly provenance: {
    readonly sourcePack: WorldPackArtifactRef;
    readonly reviewerRef: string;
    readonly reviewRef: string;
    readonly reviewedChangesetHash: string;
  };
  readonly migration: {
    readonly fromPackVersion: string;
    readonly toPackVersion: string;
    readonly migrationIds: readonly string[];
  };
}

/** Review evidence binds the export to the exact normalized changeset, not mutable local input. */
export function exportReviewedWorldPackFragment(
  changeset: unknown,
  input: ChangesetValidationInput,
  metadata: FragmentExportMetadata,
) {
  const validation = validateWorldChangeset(changeset, input);
  if (validation.status !== "applicable")
    return { ok: false as const, error: "CHANGESET_NOT_APPLICABLE" as const };
  if (metadata.provenance.reviewedChangesetHash !== validation.changesetHash)
    return { ok: false as const, error: "REVIEW_HASH_MISMATCH" as const };
  if (
    !metadata.license.trim() ||
    !metadata.provenance.reviewerRef.trim() ||
    !metadata.provenance.reviewRef.trim() ||
    !metadata.migration.fromPackVersion.trim() ||
    !metadata.migration.toPackVersion.trim()
  )
    return { ok: false as const, error: "MISSING_EXPORT_METADATA" as const };
  return {
    ok: true as const,
    value: deepFreeze({
      kind: "clockgrove.world-pack.fragment" as const,
      schemaVersion: CHANGESET_SCHEMA_VERSION,
      changesetHash: validation.changesetHash,
      changeset: validation.changeset,
      dependencies: cloneData(metadata.dependencies) as FragmentExportMetadata["dependencies"],
      license: metadata.license,
      provenance: cloneData(metadata.provenance) as FragmentExportMetadata["provenance"],
      migration: cloneData(metadata.migration) as FragmentExportMetadata["migration"],
      publication: { status: "unpublished" as const, requires: ["review", "signing"] as const },
    }),
  };
}
