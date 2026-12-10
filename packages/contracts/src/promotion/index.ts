import { array, exactKeys, record, string } from "../validation.js";

/** Creator-reviewed installation evidence, retained with the ordinary live promotion. */
export interface PackUpgradeEvidence {
  readonly artifact: PackUpgradeArtifact;
  readonly priorInstallation: PackUpgradeArtifact;
  readonly migrationIds: readonly string[];
}
export interface PackUpgradeArtifact {
  readonly packId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly engineCompatibility: string;
  readonly resourceManifestHash: string;
  readonly assetManifestHash: string;
  readonly migrationSetHash: string;
  readonly buildToolVersion: string;
}
export function decodePackUpgradeEvidence(
  value: unknown,
  path = "packUpgrade",
): PackUpgradeEvidence {
  const input = record(value, path);
  exactKeys(input, ["artifact", "priorInstallation", "migrationIds"], [], path);
  const artifact = (value: unknown, path: string): PackUpgradeArtifact => {
    const input = record(value, path);
    const keys = [
      "packId",
      "version",
      "contentHash",
      "engineCompatibility",
      "resourceManifestHash",
      "assetManifestHash",
      "migrationSetHash",
      "buildToolVersion",
    ] as const;
    exactKeys(input, keys, [], path);
    return Object.fromEntries(
      keys.map((key) => [key, string(input[key], `${path}.${key}`)]),
    ) as unknown as PackUpgradeArtifact;
  };
  return {
    artifact: artifact(input.artifact, `${path}.artifact`),
    priorInstallation: artifact(input.priorInstallation, `${path}.priorInstallation`),
    migrationIds: array(input.migrationIds, `${path}.migrationIds`).map((value, index) =>
      string(value, `${path}.migrationIds[${index}]`),
    ),
  };
}

/** Creator answers address one exact fork/live difference on the displayed live head. */
export interface PromotionAnswer {
  readonly questionId: string;
  readonly choice: "apply_proposed" | "cancel_promotion";
}

export interface PromotionConfirmation {
  readonly decision: "confirm";
  readonly operationsHash: string;
}

/** A conflict witnessed on the immutable parent and current live partition or catalog.
 * Cancellation-only questions cannot be waived by answering apply_proposed.
 */
export interface PromotionReferenceQuestion {
  readonly questionId: string;
  readonly kind:
    | "modified_reference"
    | "moved_reference"
    | "deleted_reference"
    | "occupancy"
    | "rule_policy_incompatibility"
    | "permission"
    | "asset_version"
    | "schema_migration"
    | "pack_change"
    | "budget";
  readonly choices: readonly PromotionAnswer["choice"][];
  readonly opId: string;
  readonly reference: string;
  readonly before: unknown;
  readonly current: unknown;
}

/** Durable acknowledgment of one confirmed live stock transfer. */
export interface TransferPromotionReceipt {
  readonly status: "committed" | "rejected";
  readonly promotionId: string;
  readonly requestHash: string;
  readonly operationsHash: string;
  readonly commandId: string;
  readonly authorityDecisionId: string;
  readonly canonicalEventIds: readonly string[];
  readonly packUpgrade?: PackUpgradeEvidence;
  readonly receipts: readonly {
    readonly commandId: string;
    readonly authorityDecisionId: string;
    readonly status: "committed" | "rejected";
    readonly canonicalEventIds: readonly string[];
  }[];
}
