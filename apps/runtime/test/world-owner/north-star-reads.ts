import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { withClient } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

// The submitter can read its ingestion request. Guide editions are world-private,
// even to inspectors (field_guide_version_private in 08_cognition.sql).
export function readEvidence<T>(
  owner: NativeWorldOwner,
  reader: "submitter" | "world",
  read: (client: PostgreSqlClient) => Promise<T>,
) {
  const { tenantId, worldId } = owner.scope;
  const authorization: RuntimeAuthorizationContext = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(
      reader === "world" ? `system:world:${worldId}` : "principal-runtime",
      "PrincipalId",
    ),
    privacyCeiling: {
      version: 1,
      allowedCategories:
        reader === "world" ? ["private_cognition", "public_scene"] : ["operator_evidence"],
    } as const,
  };
  return withClient(owner.fixture.environment, (client) =>
    withClientTransaction(client, { authorization }, () => read(client)),
  );
}
