// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 0.1
// test-claim: The deterministic authentication adapter passes the shared authentication conformance
//   suite
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createTestIssuer } from "../local/test-issuer.js";
import { TrustedIssuers, testIssuer } from "../src/trusted-issuers.js";
import { type AuthConformanceFixture, authenticationConformance } from "./auth-conformance.js";
import { authenticationFixture } from "./auth-fixture.js";

async function deterministicFixture(): Promise<AuthConformanceFixture> {
  const authority = authenticationFixture();
  const { provider, event } = authority;
  return {
    authority,
    credential: event.credential,
    expire: async () => {
      provider.applyEvent({ ...event, eventId: "expired", revision: 2, expiresAt: 100 });
    },
    revoke: async () => {
      provider.applyEvent({ ...event, eventId: "revoked", revision: 3, revoked: true });
    },
    linkAccount: async () => {
      const identity = { ...event.identity, provider: "linked-provider" };
      provider.linkAccount(
        identity,
        decodeOpaqueId("identity-linked", "ExternalIdentityId"),
        decodeOpaqueId("principal-runtime", "PrincipalId"),
      );
      provider.applyEvent({ ...event, eventId: "linked", credential: "linked", identity });
      return "linked";
    },
    repeatNotification: async () => {
      provider.applyEvent(event);
    },
    olderNotification: async () => {
      provider.applyEvent({ ...event, eventId: "older", revision: 2 });
    },
    driftOrganization: async () => {
      provider.applyEvent({
        ...event,
        eventId: "organization",
        revision: 2,
        organization: "admin",
      });
    },
    isolateEnvironment: async () => {
      provider.applyEvent({
        ...event,
        eventId: "environment",
        revision: 2,
        identity: { ...event.identity, environment: "production" },
      });
    },
    outage: () => {
      provider.available = false;
    },
  };
}

authenticationConformance("deterministic adapter", deterministicFixture);
/** The trusted-issuer adapter over the built-in test issuer: real signatures, no network. */
async function trustedIssuerFixture(): Promise<AuthConformanceFixture> {
  const issuer = await createTestIssuer();
  let clock = 1_000_000_000_000;
  const externalIdentityId = decodeOpaqueId("identity-runtime", "ExternalIdentityId");
  // A second provider identity has its own link (identity_links.external_identity_id is unique) and
  // resolves to the same principal once the game links it.
  const linkedIdentityId = decodeOpaqueId("identity-runtime-second", "ExternalIdentityId");
  const principalId = decodeOpaqueId("principal-runtime", "PrincipalId");
  // Management's identity links: (issuer, subject) → link; a revoked link resolves to none.
  const links = new Map<string, typeof externalIdentityId>([
    [JSON.stringify([issuer.issuer, "player"]), externalIdentityId],
  ]);
  let available = true;
  const provider = new TrustedIssuers(
    [testIssuer(issuer.setting, { now: () => clock })],
    async (iss, subject) => {
      if (!available) throw new Error("management storage unavailable");
      return links.get(JSON.stringify([iss, subject]));
    },
  );
  const issuedAt = clock / 1000;
  const credential = await issuer.mint("player", { issuedAt, expiresIn: 300 });
  const authority = authenticationFixture({
    provider,
    mapping: {
      resolvePrincipal: async (identity) =>
        identity.externalIdentityId === externalIdentityId ||
        identity.externalIdentityId === linkedIdentityId
          ? principalId
          : undefined,
    },
  });
  return {
    authority,
    credential,
    expire: async () => {
      clock = (issuedAt + 300) * 1000;
    },
    revoke: async () => {
      links.delete(JSON.stringify([issuer.issuer, "player"]));
    },
    linkAccount: async () => {
      // A new provider identity linked to the existing principal: no new person.
      links.set(JSON.stringify([issuer.issuer, "player-new-provider"]), linkedIdentityId);
      return issuer.mint("player-new-provider", { issuedAt, expiresIn: 300 });
    },
    // Tokens carry no provider notifications: there is no engine-held session to change.
    repeatNotification: async () => undefined,
    olderNotification: async () => undefined,
    driftOrganization: async () => undefined,
    isolateEnvironment: async () => {
      links.delete(JSON.stringify([issuer.issuer, "player"]));
      links.set(JSON.stringify(["https://other-issuer.test", "player"]), externalIdentityId);
    },
    outage: () => {
      available = false;
    },
  };
}

authenticationConformance("trusted issuer adapter", trustedIssuerFixture);
