import { expect } from "vitest";
import { KEEPER, read, withScenario } from "../../apps/runtime/test/dev-world-scenario-fixture.js";
import { showcaseOwner } from "../../apps/runtime/test/product-authoring-fixture.js";
import { decodeOpaqueId } from "../../packages/contracts/src/index.js";

export async function investigatorJourney() {
  return withScenario("showcase", async (client, owner, ready) => {
    const { scope, signal, status, command, settle } = showcaseOwner(client, owner, ready);
    const investigator = ready.investigator as { principalId: string; credential: string };
    expect(investigator.principalId).toBe("principal-product-investigator");
    const access = { credential: async () => investigator.credential, scope };
    const { clock } = await status();
    const commandId = decodeOpaqueId("product-utility-source", "CommandId");
    const result = await command(commandId, "world.advance", {
      // Use the same one-day utility sample and budgets as utility-counterfactual.journey.postgres.test.ts.
      schemaVersion: 1,
      targetTime: BigInt(clock.simulationTime) + 86_400_000n,
      maxInputs: 64,
      maxEvents: 256,
    });
    expect(result).toMatchObject({ outcome: "committed" });
    const why = await client.readWhy(owner.credential, { version: 1, ...scope, commandId }, signal);
    const recorded = why.traces.drafts.find((draft) => draft.objectId === KEEPER);
    if (!recorded) throw new Error("Missing committed keeper decision");
    await settle();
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
    return {
      disclosure: { mode: why.grounding.mode, label: null },
      // The text client has no counterfactual command.
      textJourney: { journey: "counterfactual-why", completed: false },
    };
  });
}
