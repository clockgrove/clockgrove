import { expect, it } from "vitest";
import { localWorldPrincipalRows } from "../local/hosted-fixture.js";
import { KEEPER, withScenario } from "./dev-world-scenario-fixture.js";
import { holdCluster, provisionTestWorld, testWorld, truthOf } from "./world-fixture.js";

it("keeps showcase product roles separate without changing owner or player", async () => {
  const world = await testWorld();
  const scope = world.birth.world;
  const spaces = world.birth.spaces.map((space) => space.spaceId);
  const held = await holdCluster(async (fixture) => {
    await provisionTestWorld(fixture, world, "principal-runtime");
    await truthOf(fixture)(localWorldPrincipalRows("local-test-issuer", scope, spaces, true));
  });
  try {
    const sql = truthOf(held.fixture);
    const memberships = JSON.parse(
      await sql(`SELECT json_agg(row_to_json(m) ORDER BY principal_id, space_id)
      FROM (SELECT principal_id, tenant_id, world_id, timeline_id, space_id, grants, privacy_ceiling
      FROM clockgrove.world_memberships) m`),
    );
    const ownerGrants = [
      "runtime:world-observe",
      "runtime:world-inspect",
      "runtime:world-command",
      "runtime:world-clock",
      "runtime:world-operate",
      "runtime:world-repair",
      "runtime:world-purchase",
      "runtime:mcp-install",
      "runtime:world-ingest",
    ];
    const expected = [
      ...spaces.map((space_id) => ({
        principal_id: "principal-runtime",
        space_id,
        grants: ownerGrants,
        privacy_ceiling: {
          version: 1,
          allowedCategories: ["public_scene", "operator_evidence", "conversation"],
        },
      })),
      ...spaces.map((space_id) => ({
        principal_id: "principal-player",
        space_id,
        grants: ["runtime:world-observe", "runtime:world-command"],
        privacy_ceiling: { version: 1, allowedCategories: ["public_scene", "conversation"] },
      })),
      {
        principal_id: "principal-product-author",
        space_id: spaces[0],
        grants: ["runtime:world-author"],
        privacy_ceiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
      },
      {
        principal_id: "principal-product-guide",
        space_id: spaces[0],
        grants: ["runtime:actor-govern", "runtime:world-inspect"],
        privacy_ceiling: { version: 1, allowedCategories: ["private_cognition"] },
      },
      {
        principal_id: "principal-product-investigator",
        space_id: spaces[0],
        grants: ["runtime:world-author", "runtime:world-inspect"],
        privacy_ceiling: {
          version: 1,
          allowedCategories: ["private_cognition", "operator_evidence"],
        },
      },
    ]
      .map((row) => ({
        ...row,
        tenant_id: scope.tenantId,
        world_id: scope.worldId,
        timeline_id: scope.timelineId,
      }))
      .sort(
        (a, b) =>
          a.principal_id.localeCompare(b.principal_id) || a.space_id!.localeCompare(b.space_id!),
      );
    expect(memberships).toEqual(expected);
    expect(localWorldPrincipalRows("local-test-issuer", scope, spaces, false)).not.toContain(
      "product-",
    );
  } finally {
    await held.close();
  }
  await withScenario("showcase", async (client, owner, ready) => {
    const author = ready.author as { principalId: string; credential: string };
    const guide = ready.guide as { principalId: string; credential: string };
    const investigator = ready.investigator as { principalId: string; credential: string };
    expect([author.principalId, guide.principalId, investigator.principalId]).toEqual([
      "principal-product-author",
      "principal-product-guide",
      "principal-product-investigator",
    ]);
    const call = async (
      credential: string,
      endpoint: `/v1/runtime/${string}`,
      body: object,
      scope = owner.scope,
    ) => {
      const { status, body: answer } = await client.interact(
        { credential: async () => credential, scope },
        endpoint,
        body,
      );
      return { status, body: answer };
    };
    const read = { actorId: KEEPER, path: "goals.md" };
    expect(await call(author.credential, "/v1/runtime/actor-documents/read", read)).toEqual({
      status: 403,
      body: { error: "authorization_refused" },
    });
    expect(
      await call(guide.credential, "/v1/runtime/previews/fork-pair", { pairId: "guide-denied" }),
    ).toEqual({
      status: 403,
      body: { error: "authorization_refused" },
    });
    expect(
      await call(investigator.credential, "/v1/runtime/actor-documents/change", {
        actorId: KEEPER,
        initialize: "pack-goals",
      }),
    ).toEqual({ status: 403, body: { error: "authorization_refused" } });
    const changed = await call(guide.credential, "/v1/runtime/actor-documents/change", {
      actorId: KEEPER,
      changeSetId: "guide-goals",
      operations: [{ op: "create", path: "goals.md", content: "Keep the local showcase safe." }],
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const document = await call(guide.credential, "/v1/runtime/actor-documents/read", read);
    expect(document.status, JSON.stringify(document.body)).toBe(200);
    expect(document.body).toMatchObject({ content: "Keep the local showcase safe." });
    const preview = await call(author.credential, "/v1/runtime/previews/fork-pair", {
      pairId: "author-preview",
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    for (const [credential, endpoint, body] of [
      [author.credential, "/v1/runtime/previews/fork-pair", { pairId: "outside-author" }],
      [investigator.credential, "/v1/runtime/actor-documents/read", read],
      [
        guide.credential,
        "/v1/runtime/actor-documents/change",
        { actorId: KEEPER, initialize: "pack-goals" },
      ],
    ] as const) {
      expect(
        await call(credential, endpoint, body, {
          ...owner.scope,
          spaceId: "fixture.zz-household-store" as never,
        }),
      ).toEqual({
        status: 403,
        body: { error: "authorization_refused" },
      });
    }
  });
});
