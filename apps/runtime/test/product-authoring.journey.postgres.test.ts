// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Public SDK authoring admits and applies a scoped preview through native PostgreSQL
//   owners, preserves live state and exact retry identity, and refuses other roles and spaces.
import { encodeCanonicalNode } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { withScenario } from "./dev-world-scenario-fixture.js";
import { authorPreview } from "./product-authoring-fixture.js";

it("authors an applied preview through the public SDK with scoped authority and exact retries", async () => {
  await withScenario("showcase", async (client, owner, ready) => {
    const guide = ready.guide as { credential: string };
    const investigator = ready.investigator as { principalId: string; credential: string };
    const { author, credential, scope, signal, changeset, request, apply } = await authorPreview(
      client,
      owner,
      ready,
    );
    for (const applicationRunId of ["product/run", "p".repeat(164)]) {
      const invalid = await client.interact(
        { credential, scope },
        "/v1/runtime/authoring-workflow/start",
        { ...request, applicationRunId },
      );
      expect({ status: invalid.status, body: invalid.body }).toEqual({
        status: 400,
        body: { error: "invalid_inspection_request" },
      });
      const absent = await client.interact(
        { credential, scope },
        "/v1/runtime/authoring-workflow",
        { version: 1, applicationRunId },
      );
      expect({ status: absent.status, body: absent.body }).toEqual({
        status: 403,
        body: { error: "authorization_refused" },
      });
    }
    const { preview } = await apply();
    const refused = { status: 403, body: { error: "authorization_refused" } };
    const call = async (token: string, body: object, accessScope = scope) => {
      const answer = await client.interact(
        { credential: async () => token, scope: accessScope },
        "/v1/runtime/authoring-workflow/start",
        body,
      );
      return { status: answer.status, body: answer.body };
    };
    const { version: _, tenantId: _t, worldId: _w, timelineId: _l, spaceId: _s, ...body } = request;
    expect(await call(guide.credential, body)).toEqual(refused);
    expect(
      await call(author.credential, {
        ...body,
        changeset: encodeCanonicalNode({ ...changeset, intentSummary: "Changed retry" }),
      }),
    ).toEqual(refused);
    expect(
      await call(investigator.credential, {
        ...body,
        changeset: encodeCanonicalNode({
          ...changeset,
          source: { kind: "hand-authored", authorRef: investigator.principalId },
        }),
      }),
    ).toEqual(refused);
    expect(
      await call(author.credential, body, {
        ...scope,
        spaceId: decodeOpaqueId("fixture.zz-household-store", "SpaceId"),
      }),
    ).toEqual(refused);
    expect(await client.startAuthoringWorkflow(credential, request, signal)).toEqual(preview);
  });
});
