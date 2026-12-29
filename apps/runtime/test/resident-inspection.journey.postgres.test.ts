// test-tier: 1
// test-seconds: 20
// test-claim: Only the owner can inspect a witness's evidence and regard for recognized players.
// test-reason: Guest actions and owner inspection share a running Worker and PostgreSQL world.

import { decodeResidentBeliefs } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";

it("audits the owner's read of a witness's beliefs and regard", async ({ onTestFinished }) => {
  const town = await (await guestWorlds(onTestFinished))("inspection", true, undefined, {
    steadyWeather: true,
    tellDeeds: true,
    policy: { actLengths: { pickup: 0 } },
  });
  const { world, call } = town;
  const { read } = journalOf(town);
  const actorId = "beacon.master";
  const inspect = (token: string) =>
    poster(world.origin)(
      "/v1/runtime/residents/beliefs",
      { version: 1, ...world.scope, spaceId: "beacon.hall", actorId },
      token,
    );
  const player = (await call("shared_join")).value;
  const other = (await call("shared_join")).value;
  const { value } = await call("shared_carry", {
    token: player.token,
    act: "pickup",
    thingId: "beacon.hammer",
  });
  expect(value.outcome).toMatchObject({ status: "committed" });
  expect((await inspect(world.owner.credential)).status).toBe(403);
  await adminSql(
    town.fixture!.environment,
    `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect'),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","private_cognition"]}' WHERE principal_id IN ('principal-runtime','principal-player')`,
  );
  const denied = await inspect(world.player.credential);
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain(player.personaId);
  const response = await inspect(world.owner.credential);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  const view = decodeResidentBeliefs(body);
  const name = "Guest " + player.personaId.slice(14, 20);
  const took = view.beliefs.filter((b) => b.revision.proposition.relation === "took");
  expect(took).toMatchObject([
    {
      words: expect.stringContaining(name),
      revision: {
        confidence: 9000,
        deed: { source: "seen", thingId: "beacon.hammer", doer: { personId: player.personaId } },
      },
      perceptions: [{ modality: "sight" }],
    },
  ]);
  expect(view.regard).toContainEqual(
    expect.objectContaining({
      personId: player.personaId,
      name,
      response: "refuse",
      wrongs: [took[0]!.revision.beliefId],
    }),
  );
  expect(JSON.stringify(view)).not.toContain(other.personaId);
  expect(
    await read(
      "SELECT principal_id,decision,reason_code FROM clockgrove.inspector_accesses WHERE subject='decision-cognition' AND entry_id=$1 ORDER BY access_id",
      [JSON.stringify(["resident", actorId])],
    ),
  ).toMatchObject([
    { principal_id: world.owner.principalId, decision: "deny" },
    { principal_id: world.player.principalId, decision: "deny" },
    { principal_id: world.owner.principalId, decision: "allow", reason_code: "served" },
  ]);
});
