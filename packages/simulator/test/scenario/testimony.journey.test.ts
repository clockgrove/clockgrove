import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { WORLDS_ROOT } from "../../cli/repo.js";
import { runNamedScenario } from "../../cli/scenario.js";

it("matches the committed reference for a porch claim learned through Tell", async () => {
  const result = await runNamedScenario({
    packRoot: WORLDS_ROOT,
    name: "porch-testimony",
    runtime: "node",
  });
  expect(result.status, JSON.stringify(result.refusal)).toBe("ok");
  expect(result.result).toMatchObject({
    golden: { status: "match" },
    bundle: {
      assertions: expect.arrayContaining([
        expect.objectContaining({ id: "confidence", observed: 3825, passed: true }),
      ]),
    },
  });
});

it("pins the recipient’s directed trust, rainy choice, firsthand citation and witnessed lesson", async () => {
  const result = await runNamedScenario({
    packRoot: WORLDS_ROOT,
    name: "elder-teaches-young",
    runtime: "node",
  });
  expect(result.status, JSON.stringify(result.refusal)).toBe("ok");
  expect(result.result).toMatchObject({
    golden: { status: "match" },
    bundle: {
      assertions: expect.arrayContaining([
        expect.objectContaining({ id: "trust-before-tell", observed: 5100, passed: true }),
        expect.objectContaining({ id: "confidence", observed: 3825, passed: true }),
        expect.objectContaining({ id: "testimony", observed: "testimony", passed: true }),
        expect.objectContaining({ id: "revised-confidence", observed: 4825, passed: true }),
        expect.objectContaining({
          id: "main-choice",
          expected: { kind: "seek-shelter", targetObjectId: "fixture.porch" },
          observedKind: "composite",
          passed: true,
        }),
        expect.objectContaining({
          id: "no-teaching-choice",
          expected: { kind: "stay" },
          observedKind: "composite",
          passed: true,
        }),
      ]),
      runs: expect.arrayContaining([
        expect.objectContaining({
          name: "missed-demonstration",
          cognition: expect.objectContaining({
            episodes: [
              expect.objectContaining({
                sourceEventType: "resource.consumed",
                provenance: expect.objectContaining({ ownerActorId: "fixture.companion" }),
              }),
            ],
            beliefs: [
              expect.objectContaining({
                proposition: {
                  subject: "fixture.trash-can",
                  relation: "relieves-hunger",
                  object: "fixture.companion",
                },
              }),
            ],
          }),
        }),
      ]),
    },
  });
});

it("pins social choices, the recipient's refusal reason, and replay", async () => {
  const result = await runNamedScenario({
    packRoot: fileURLToPath(new URL("../fixtures/neutral", import.meta.url)),
    name: "social-offers",
    runtime: "node",
  });
  expect(result.status, JSON.stringify(result.refusal)).toBe("ok");
  expect(result.result).toMatchObject({
    golden: { status: "match" },
    bundle: {
      assertions: expect.arrayContaining([
        expect.objectContaining({ id: "lead-accepted", observed: "accepted", passed: true }),
      ]),
    },
  });
});
