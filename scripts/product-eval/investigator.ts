import { expect } from "vitest";
import type { RuntimeStateView } from "../../apps/runtime/src/inspector.js";
import { KEEPER, read, withScenario } from "../../apps/runtime/test/dev-world-scenario-fixture.js";
import { decodeCanonicalNode, encodeCanonicalNode } from "../../packages/application/src/index.js";
import { decodeBrowserScope, decodeOpaqueId } from "../../packages/contracts/src/index.js";

export async function investigatorJourney() {
  return withScenario("showcase", async (client, owner, ready) => {
    const scope = decodeBrowserScope(owner.scope);
    const investigator = ready.investigator as { principalId: string; credential: string };
    expect(investigator.principalId).toBe("principal-product-investigator");
    const access = { credential: async () => investigator.credential, scope };
    const signal = new AbortController().signal;
    const { clock } = await client.readWorldStatus(owner.credential, scope, signal);
    const request = async (endpoint: string, body: object) => {
      const response = await fetch(`${client.origin}/v1/runtime/${endpoint}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await owner.credential()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ schemaVersion: 1, ...scope, ...body }),
      });
      const value = await response.json();
      expect(response.status, JSON.stringify(value)).toBe(200);
      return decodeCanonicalNode(value);
    };
    const placement = ((await request("runtime-state", {})) as RuntimeStateView).placement.value;
    const commandId = decodeOpaqueId("product-utility-source", "CommandId");
    const { tenantId, worldId, timelineId } = scope;
    const result = await request("commands", {
      routingEpoch: String(placement.routingEpoch),
      authorityEpoch: String(placement.routingEpoch),
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId,
        type: "world.advance",
        target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
        expected: { partitionRevision: placement.projectionRevision },
        issuedAt: new Date().toISOString(),
        context: { version: 1, correlationId: commandId, requestId: commandId },
        attribution: {
          effectiveActorId: (ready.owner as { principalId: string }).principalId,
          causalRootActionId: commandId,
        },
        // Use the same one-day utility sample and budgets as utility-counterfactual.journey.postgres.test.ts.
        payload: {
          schemaVersion: 1,
          targetTime: BigInt(clock.simulationTime) + 86_400_000n,
          maxInputs: 64,
          maxEvents: 256,
        },
      }),
    });
    expect(result).toMatchObject({ outcome: "committed" });
    const why = await client.readWhy(owner.credential, { version: 1, ...scope, commandId }, signal);
    const recorded = why.traces.drafts.find((draft) => draft.objectId === KEEPER);
    if (!recorded) throw new Error("Missing committed keeper decision");
    const current = await client.readWorldStatus(owner.credential, scope, signal);
    const settle = await fetch((ready.clock as { advance: string }).advance, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await owner.credential()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...scope, throughMs: Number(current.clock.simulationTime) }),
    });
    expect(settle.status).toBe(200);
    expect(await settle.json()).toMatchObject({ complete: true });
    const { previewTimelineId } = await read(
      client,
      { scope, credential: async () => (ready.author as { credential: string }).credential },
      "/v1/runtime/previews/fork-pair",
      { pairId: "product-counterfactual" },
    );
    // The author creates the cut. Only the investigator reads the private comparison.
    const comparison = await read(client, access, "/v1/runtime/why/counterfactual", {
      commandId,
      draftIndex: recorded.draftIndex,
      previewTimelineId,
      interventions: [{ kind: "need", need: "hunger", value: 3500 }],
    });
    expect(comparison).toMatchObject({
      status: "compared",
      previewTimelineId,
      privacyClass: "private_cognition",
      scope: { evaluator: "clockgrove.routine-utility", version: 1 },
      actual: { label: "actual", trace: recorded },
      hypothetical: {
        label: "hypothetical",
        trace: {
          inputRevision: recorded.inputRevision,
          objectId: KEEPER,
          candidates: expect.arrayContaining([
            expect.objectContaining({
              features: expect.arrayContaining([{ name: "hunger", value: "3500" }]),
            }),
          ]),
        },
      },
    });
    // The text client has no counterfactual command.
    return { journey: "counterfactual-why", completed: false };
  });
}
