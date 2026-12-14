import { expect } from "vitest";
import { KEEPER, read, withScenario } from "../../apps/runtime/test/dev-world-scenario-fixture.js";
import { authorPreview } from "../../apps/runtime/test/product-authoring-fixture.js";

export async function roleJourneys() {
  return withScenario("showcase", async (client, owner, ready) => {
    const workflow = await authorPreview(client, owner, ready);
    const { liveWeather } = await workflow.apply();

    // This checks the local guide grant only. The native elder and kit exercise guide.share and guide.read.
    const guide = ready.guide as { principalId: string; credential: string };
    expect(guide.principalId).toBe("principal-product-guide");
    const access = { ...owner, credential: async () => guide.credential };
    const path = "goals.md";
    const source = `${guide.principalId}: Live scene rain intensity is ${liveWeather.rainIntensity}. Shelter availability is unknown.`;
    const advise = async (
      content: string,
      operation: { op: "create" } | { op: "patch"; expectedVersion: number },
    ) => {
      const version = operation.op === "create" ? 1 : operation.expectedVersion + 1;
      const result = await read(client, access, "/v1/runtime/actor-documents/change", {
        actorId: KEEPER,
        changeSetId: `product-guide-${version}`,
        operations: [{ ...operation, path, content }],
      });
      expect(result).toMatchObject({ status: "committed", documents: [{ path, version }] });
      const document = await read(client, access, "/v1/runtime/actor-documents/read", {
        actorId: KEEPER,
        path,
      });
      expect(document).toMatchObject({ content });
    };
    await advise(`${source} Seek cover.`, { op: "create" });
    await advise(`${source} Check shelter capacity before leading others there.`, {
      op: "patch",
      expectedVersion: 1,
    });

    // The text client's tasks command only reads workflows. It cannot start one or change goals.
    return [
      { journey: "author-preview", completed: false },
      { journey: "guide", completed: false },
    ];
  });
}
