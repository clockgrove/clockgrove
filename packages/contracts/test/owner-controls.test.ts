import { describe, expect, it } from "vitest";
import * as client from "../src/client.js";
import {
  decodeEffectApprovalsAnswer,
  decodeMcpChangeAnswer,
  decodeMcpInstallationsAnswer,
  decodeMcpOAuthBeginAnswer,
  decodeUncertainEffectsAnswer,
} from "../src/owner-controls.js";
import { ContractDecodeError } from "../src/validation.js";

// The shape `PostgreSqlEffectApprovals` reads (`created_at::text` and so on).
const approval = {
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
  approvalId: "approval-1",
  effectId: "effect-1",
  principalId: "principal-a",
  approverPrincipalId: "principal-a",
  argumentsHash: "a".repeat(64),
  effectHash: "b".repeat(64),
  argumentsArtifactId: null,
  expirySeconds: 600,
  createdAt: "2026-12-02 10:00:00+00",
  expiresAt: "2026-12-02 10:10:00+00",
  state: "pending",
  decision: null,
  decidedBy: null,
  decidedAt: null,
  revokedBy: null,
  revokedAt: null,
  consumedBy: null,
  consumedAt: null,
};
const grant = {
  bindingId: "binding",
  installationId: "static",
  candidateId: "tool:search",
  schemaHash: "c".repeat(64),
  protocolVersion: "2025-11-25",
  scopeType: "world",
  scopeId: "world-a",
  effect: "allow",
  enabled: true,
  constraints: { callsPerTurn: 1, effectClasses: ["read"], approvalRequired: true },
  tenantId: "tenant-a",
};

describe("owner controls", () => {
  it("decodes effect approval and uncertainty answers", () => {
    const answer = decodeEffectApprovalsAnswer({
      approvals: [{ approval, capability: "fixture-write", arguments: { q: "exact" } }],
    });
    expect(answer.approvals[0]).toEqual({
      approval,
      capability: "fixture-write",
      arguments: { q: "exact" },
    });
    expect(
      decodeUncertainEffectsAnswer({
        uncertain: [
          {
            effectId: "effect-1",
            callId: "call",
            principalId: "principal-a",
            attemptId: "attempt",
            outcomeCode: "reply_lost",
            completedAt: "2026-12-02 10:00:00+00",
            retryAllowed: false,
          },
        ],
      }).uncertain[0]?.retryAllowed,
    ).toBe(false);
    expect(() =>
      decodeEffectApprovalsAnswer({ approvals: [{ approval: { ...approval, state: "lost" } }] }),
    ).toThrow(ContractDecodeError);
  });

  it("decodes MCP installations, their grants and change answers", () => {
    const listed = decodeMcpInstallationsAnswer({
      installations: [
        {
          installation_id: "static",
          space_id: "space-a",
          url: "https://fixture.example/static",
          status: "active",
          drifted: [],
          revision: "3",
          snapshot: {
            protocolVersion: "2025-11-25",
            serverIdentity: { name: "fixture" },
            protocolMetadata: {},
            candidates: [
              {
                id: "tool:search",
                kind: "tool",
                schemaHash: "c".repeat(64),
                schema: {},
                metadata: { description: "Search" },
                enabled: false,
                effectClass: "external-write",
              },
            ],
          },
          reviews: {
            "tool:search": {
              schemaHash: "c".repeat(64),
              protocolVersion: "2025-11-25",
              effectClass: "read",
              enabled: true,
              reviewer: "principal-a",
            },
          },
          bindings: [grant],
        },
      ],
    });
    const [installation] = listed.installations;
    expect(installation?.bindings[0]?.constraints).toEqual({
      callsPerTurn: 1,
      effectClasses: ["read"],
      approvalRequired: true,
    });
    expect(installation?.reviews["tool:search"]?.effectClass).toBe("read");
    expect(installation?.snapshot.candidates[0]?.kind).toBe("tool");
    expect(() =>
      decodeMcpInstallationsAnswer({
        installations: [{ ...installation, bindings: [{ ...grant, scopeType: "galaxy" }] }],
      }),
    ).toThrow(ContractDecodeError);
    expect(decodeMcpChangeAnswer({ ok: true })).toEqual({ ok: true });
    expect(() => decodeMcpChangeAnswer({ error: "installation_unavailable" })).toThrow(
      ContractDecodeError,
    );
    expect(
      decodeMcpOAuthBeginAnswer({ authorizationUrl: "https://auth.example/authorize?x=1" }),
    ).toEqual({ authorizationUrl: "https://auth.example/authorize?x=1" });
    expect(() => decodeMcpOAuthBeginAnswer({ authorizationUrl: "not a url" })).toThrow(
      ContractDecodeError,
    );
  });

  it("is part of the client entry", () => {
    expect(client.MCP_ROUTES).toContain("bind");
    expect(client.EFFECT_CONTROL_ROUTES).toContain("decide");
    expect(client.decodeEffectApprovalsAnswer).toBe(decodeEffectApprovalsAnswer);
    expect(client.decodeMcpInstallationsAnswer).toBe(decodeMcpInstallationsAnswer);
  });
});
