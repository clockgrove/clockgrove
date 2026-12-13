import {
  type ConversationStore,
  InMemoryRuntimeLogger,
  type RuntimeAuthorizationScope,
  type WorldAuthorization,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  type PrincipalId,
  type PrivacyCeiling,
  type ResidentHistory,
} from "@clockgrove/contracts";
import { ActorMuteRefusedError, ActorMuteTargetNotFoundError } from "@clockgrove/persistence";
import { describe, expect, it, vi } from "vitest";

import { TrustedRuntimeRequestAuthenticator } from "../src/trusted-composition.js";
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
  it("lists a branch participant's archives under the branch conversation membership only", async () => {
    const fixture = authenticationFixture();
    const scope = {
      tenantId: "tenant-runtime",
      worldId: "world-runtime",
      timelineId: "branch:0123456789abcdef0123456789abcdef",
      spaceId: "space-runtime",
    };
    // On a branch the physical read admits public_scene and operator_evidence (migration 03_journal's
    // physical_fork_members); the conversation category comes from the branch conversation membership.
    const membership =
      (
        membershipId: string,
        allowedCategories: PrivacyCeiling["allowedCategories"],
        personaId = "branch-persona",
      ) =>
      async (
        principalId: PrincipalId,
        resolved: RuntimeAuthorizationScope,
      ): Promise<WorldAuthorization> => ({
        principalId,
        ...resolved,
        membershipId: decodeOpaqueId(membershipId, "WorldMembershipId"),
        personaId: decodeOpaqueId(personaId, "WorldPersonaId"),
        roles: [],
        grants: [decodeOpaqueId("runtime:world-observe", "GrantRef")],
        privacyCeiling: { version: 1, allowedCategories },
      });
    let conversationMember = true;
    const conversationMembership = membership("branch-conversation", [
      "public_scene",
      "conversation",
    ]);
    const authenticator = new TrustedRuntimeRequestAuthenticator({
      provider: fixture.provider,
      mapping: fixture.provider,
      workspace: { resolveWorkspace: async () => undefined },
      world: { resolveWorld: async () => undefined },
      // Negative control: the physical read context carries a conversation category and its own persona,
      // so a regression that fell back to it would list archives under "branch-read" and fail below.
      physicalReadWorld: {
        resolveWorld: membership(
          "branch-read",
          ["public_scene", "operator_evidence", "conversation"],
          "physical-persona",
        ),
      },
      conversationWorld: {
        resolveWorld: async (principalId, resolved) =>
          conversationMember ? conversationMembership(principalId, resolved) : undefined,
      },
      codeVersion: "test",
      requestMetadata: () => ({
        requestId: "request-runtime",
        correlationId: decodeOpaqueId("correlation-runtime", "CorrelationId"),
      }),
    });
    const listedBy: string[] = [];
    const store = {
      list: async (participant: { worldMembershipId?: string; personaId?: string }) => {
        listedBy.push(`${participant.worldMembershipId}/${participant.personaId}`);
        return [
          {
            sessionId: "branch-session",
            scope,
            title: "Branch archive",
            state: "archived",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-02T00:00:00.000Z",
          },
        ];
      },
    } as unknown as ConversationStore;
    const worker = new RuntimeWorker(authenticator, {
      getSpace: () => {
        throw new Error("must not route");
      },
      observation: {
        observe: () => Promise.reject(new Error("not observed")),
        residentHistory: async (input) =>
          ({ version: 1, actorId: input.actorId }) as unknown as ResidentHistory,
      },
      conversations: (operation) => operation(store),
    });
    const archives = async () => {
      const response = await worker.fetch(
        new Request("http://runtime.test/v1/runtime/residents/history", {
          method: "POST",
          headers: { authorization: "Bearer valid", "content-type": "application/json" },
          body: JSON.stringify({ version: 1, ...scope, actorId: "keeper" }),
        }),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { archives: unknown }).archives;
    };
    expect(await archives()).toEqual([
      {
        sessionId: "branch-session",
        title: "Branch archive",
        state: "archived",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    ]);
    expect(listedBy).toEqual(["branch-conversation/branch-persona"]);
    conversationMember = false;
    expect(await archives()).toBe("withheld");
    expect(listedBy).toEqual(["branch-conversation/branch-persona"]);
  });
});
