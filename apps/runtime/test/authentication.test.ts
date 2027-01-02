// test-tier: 0
// test-seconds: 0
// test-claim: Account relinking, revoked participation and unauthenticated or claimed identities
//   are all refused, and a database-refused Settings mute read is logged as denied

import { InMemoryRuntimeLogger } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { ActorMuteRefusedError, ActorMuteTargetNotFoundError } from "@clockgrove/persistence";
import { describe, expect, it, vi } from "vitest";

import { RuntimeWorker } from "../src/worker.js";
import { authenticationFixture, authenticationRequest } from "./auth-fixture.js";

// Session and identity conformance is shared in auth-conformance.ts; these are the canonical
// authorization regressions it does not cover.
describe("canonical authorization regressions", () => {
  it("refuses rebinding an explicitly linked account to another principal", () => {
    const fixture = authenticationFixture();
    const identity = { ...fixture.event.identity, provider: "other-provider" };
    const link = (principal: string) =>
      fixture.provider.linkAccount(
        identity,
        decodeOpaqueId("identity-other", "ExternalIdentityId"),
        decodeOpaqueId(principal, "PrincipalId"),
      );
    link("principal-runtime");
    expect(() => link("attacker")).toThrow();
  });
  it("checks world participation revocation on each request", async () => {
    const fixture = authenticationFixture();
    await fixture.authenticator.authenticate(authenticationRequest());
    fixture.removeWorld();
    await expect(fixture.authenticator.authenticate(authenticationRequest())).rejects.toThrow();
  });
  it("fails closed without authentication and never routes or trusts caller claims", async () => {
    const fixture = authenticationFixture();
    const getSpace = vi.fn(() => {
      throw new Error("must not route");
    });
    const worker = new RuntimeWorker(fixture.authenticator, { getSpace });
    const request = authenticationRequest();
    request.headers.delete("authorization");
    expect((await worker.fetch(request)).status).toBe(401);
    expect(
      (await worker.fetch(authenticationRequest({ roles: ["admin"], grants: ["all"] }))).status,
    ).toBe(400);
    expect(getSpace).not.toHaveBeenCalled();
  });
  it("logs a Settings mute the database refuses as denied, and every direct answer's outcome", async () => {
    const fixture = authenticationFixture();
    fixture.setWorldGrants([decodeOpaqueId("runtime:actor-govern", "GrantRef")]);
    fixture.setPrivacyCeiling({ version: 1, allowedCategories: ["private_cognition"] });
    const getSpace = () => {
      throw new Error("must not route");
    };
    const settingsLog = async (readActorMute?: () => Promise<boolean>) => {
      const logger = new InMemoryRuntimeLogger();
      const worker = new RuntimeWorker(
        fixture.authenticator,
        readActorMute ? { getSpace, readActorMute } : { getSpace },
        logger,
      );
      const { status } = await worker.fetch(
        new Request("http://runtime.test/v1/runtime/settings/mute", {
          method: "POST",
          headers: { authorization: "Bearer valid", "content-type": "application/json" },
          body: JSON.stringify({
            version: 1,
            tenantId: "tenant-runtime",
            worldId: "world-runtime",
            timelineId: "timeline-runtime",
            spaceId: "space-runtime",
            actorId: "keeper",
            sessionId: null,
          }),
        }),
      );
      return logger.records.map(({ event, authorization, outcome, code }) => ({
        status,
        event,
        authorization,
        outcome,
        code,
      }));
    };
    const event = "scene_observation_answered";
    // The database's own govern check refuses after the runtime's grant check passed.
    expect(await settingsLog(() => Promise.reject(new ActorMuteRefusedError()))).toEqual([
      {
        status: 403,
        event,
        authorization: "denied",
        outcome: "refused",
        code: "authorization_refused",
      },
    ]);
    expect(await settingsLog(() => Promise.reject(new ActorMuteTargetNotFoundError()))).toEqual([
      {
        status: 404,
        event,
        authorization: "authorized",
        outcome: "refused",
        code: "conversation_not_found",
      },
    ]);
    expect(await settingsLog()).toEqual([
      { status: 503, event, authorization: "authorized", outcome: "unavailable", code: undefined },
    ]);
  });
});
