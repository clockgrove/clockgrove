import { decodeOpaqueId } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  authorizeRuntimePrincipal,
  CAPABILITY_REGISTRY,
  CapabilityGrants,
  JOURNAL_EVENT_REGISTRY,
  JOURNAL_EVENT_TYPES,
  NO_PRIVACY_CEILING,
  SELF_CAPABILITIES,
  type WorldAuthorization,
  type WorldAuthorizationPort,
} from "../src/index.js";

const principalId = decodeOpaqueId("world-owner-principal", "PrincipalId");
const identity = {
  externalIdentityId: decodeOpaqueId("world-owner-identity", "ExternalIdentityId"),
  authentication: {
    issuer: "https://issuer.test",
    authenticatedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_600_000,
  },
  facts: { ageVerified: true, region: "NZ" },
};
const authentication = {
  method: "issuer-token",
  issuer: "https://issuer.test",
  authenticatedAt: 1_700_000_000_000,
  expiresAt: 1_700_000_600_000,
};
const scope = {
  tenantId: decodeOpaqueId("world-owner-tenant", "TenantId"),
  worldId: decodeOpaqueId("world-owner-world", "WorldId"),
  timelineId: decodeOpaqueId("world-owner-timeline", "TimelineId"),
  spaceId: decodeOpaqueId("world-owner-space", "SpaceId"),
};
const workspace = {
  async resolveWorkspace() {
    return {
      principalId,
      tenantId: scope.tenantId,
      membershipId: decodeOpaqueId("admin-membership", "WorkspaceMembershipId"),
      roles: [decodeOpaqueId("administrator", "RoleId")],
      grants: [decodeOpaqueId("runtime:world-command", "GrantRef")],
    };
  },
};
const participant: WorldAuthorization = {
  ...scope,
  principalId,
  membershipId: decodeOpaqueId("committed-participant", "WorldMembershipId"),
  personaId: decodeOpaqueId("committed-persona", "WorldPersonaId"),
  roles: [],
  grants: [decodeOpaqueId("runtime:world-command", "GrantRef")],
  privacyCeiling: NO_PRIVACY_CEILING,
};

describe("physical world-command authorization", () => {
  it.each([
    {
      name: "administration without participation",
      membership: undefined,
      reason: "world-participation-absent",
    },
    {
      name: "participation without a grant",
      membership: { ...participant, grants: [] },
      reason: "runtime-grant-missing",
    },
    {
      name: "no-op grant only",
      membership: { ...participant, grants: [decodeOpaqueId("runtime:no-op", "GrantRef")] },
      reason: "runtime-grant-missing",
    },
  ])("refuses $name", async ({ membership, reason }) => {
    const world: WorldAuthorizationPort = {
      async resolveWorld() {
        return membership;
      },
    };
    await expect(
      authorizeRuntimePrincipal(
        identity,
        principalId,
        scope,
        { workspace, world },
        "runtime:world-command",
      ),
    ).rejects.toMatchObject({
      name: "AuthorizationRefusedError",
      denial: {
        reasonCode: reason,
        inputs: {
          principalId,
          roles: [],
          grants: membership?.grants ?? [],
          privacyCeiling: NO_PRIVACY_CEILING,
          callerKind: "person",
          authentication,
        },
      },
    });
  });
  it("accepts only committed participation's world-command authority", async () => {
    const world: WorldAuthorizationPort = {
      async resolveWorld() {
        return participant;
      },
    };
    await expect(
      authorizeRuntimePrincipal(
        identity,
        principalId,
        scope,
        { workspace, world },
        "runtime:world-command",
      ),
    ).resolves.toEqual({
      principalId,
      externalIdentityId: identity.externalIdentityId,
      workspaceMembershipId: "admin-membership",
      worldMembershipId: "committed-participant",
      personaId: "committed-persona",
      roles: [],
      grants: ["runtime:world-command"],
      privacyCeiling: NO_PRIVACY_CEILING,
      callerKind: "person",
      facts: { ageVerified: true, region: "NZ" },
      authentication,
    });
    await expect(
      authorizeRuntimePrincipal(identity, principalId, scope, { workspace, world }),
    ).rejects.toMatchObject({
      name: "AuthorizationRefusedError",
      denial: {
        reasonCode: "runtime-grant-missing",
        inputs: {
          principalId,
          worldMembershipId: "committed-participant",
          personaId: "committed-persona",
          roles: [],
          grants: ["runtime:world-command"],
          privacyCeiling: NO_PRIVACY_CEILING,
          callerKind: "person",
          authentication,
        },
      },
    });
  });
});

it("registers bounded exact-edition guide intents and grants only the scoped reader", () => {
  const share = {
    documentId: "guide-1",
    version: 1,
    audienceActorIds: ["kit", "elder"],
    recipientActorIds: ["kit"],
  };
  const grant = new CapabilityGrants(
    CAPABILITY_REGISTRY,
    ["guide.share", "guide.read", "guide.revoke"].map((capability) => ({
      capability,
      callsPerTurn: 1,
    })),
    new Set(),
  );
  expect(grant.authorize({ capability: "guide.share", input: share }).accepted).toBe(true);
  for (const input of [
    { ...share, version: "latest" },
    { ...share, version: 0 },
    { ...share, actorId: "forged" },
    { ...share, recipientActorIds: ["outsider"] },
    { ...share, recipientActorIds: [] },
    { ...share, audienceActorIds: ["kit", "kit"] },
    { ...share, audienceActorIds: Array.from({ length: 65 }, (_, i) => `actor-${i}`) },
  ])
    expect(grant.authorize({ capability: "guide.share", input })).toEqual({
      accepted: false,
      code: "invalid_input",
    });
  expect(
    grant.authorize({
      capability: "guide.read",
      input: { documentId: "guide-1", version: 1, citationOrdinal: 1 },
    }).accepted,
  ).toBe(true);
  expect(
    grant.authorize({
      capability: "guide.read",
      input: { documentId: "guide-1", version: 1, citationOrdinal: 0 },
    }),
  ).toEqual({ accepted: false, code: "invalid_input" });
  expect(
    grant.authorize({ capability: "guide.revoke", input: { shareId: "share-1" } }).accepted,
  ).toBe(true);
  expect(
    grant.revoke("guide.share").authorize({ capability: "guide.share", input: share }),
  ).toEqual({ accepted: false, code: "revoked" });
  for (const name of ["guide.share", "guide.revoke"]) {
    expect(SELF_CAPABILITIES.has(name)).toBe(true);
    expect(
      CAPABILITY_REGISTRY.grantsFor(["runtime:world-command", "runtime:world-observe"]).available(),
    ).toContain(name);
    expect(CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe"]).available()).not.toContain(
      name,
    );
  }
  expect(SELF_CAPABILITIES.has("guide.read")).toBe(true);
  expect(CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe"]).available()).toContain(
    "guide.read",
  );
  expect(CAPABILITY_REGISTRY.grantsFor(["runtime:world-command"]).available()).not.toContain(
    "guide.read",
  );
  expect(CAPABILITY_REGISTRY.get("guide.share")?.requiredRuntimeGrant).toBe(
    "runtime:world-command",
  );
  expect(CAPABILITY_REGISTRY.get("guide.revoke")?.requiredRuntimeGrant).toBe(
    "runtime:world-command",
  );
  expect(CAPABILITY_REGISTRY.get("guide.read")?.requiredRuntimeGrant).toBe("runtime:world-observe");
  for (const type of ["FieldGuideShared", "FieldGuideShareRevoked"]) {
    expect(JOURNAL_EVENT_REGISTRY.entries).toContainEqual({ type, schemaVersion: 1 });
    expect(JOURNAL_EVENT_TYPES).not.toContain(type);
  }
});
