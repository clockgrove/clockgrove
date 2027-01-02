// test-tier: 1
// test-seconds: 20
// test-claim: Only the owner can inspect a witness's evidence and regard for recognized players.
// test-reason: Guest actions and owner inspection share a running Worker and PostgreSQL world.

import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  decodeOpaqueId,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { waitForShove } from "./wait-for-shove.js";

it("audits the owner's read of a witness's beliefs and regard", async ({ onTestFinished }) => {
  const town = await (await guestWorlds(onTestFinished))("inspection", true, undefined, {
    steadyWeather: true,
    tellDeeds: true,
    policy: { livingOnly: true },
  });
  const { world, call } = town;

  const actorId = "beacon.master";
  const inspect = (token: string) =>
    poster(world.origin)(
      "/v1/runtime/residents/beliefs",
      { version: 1, ...world.scope, actorId },
      token,
    );
  const player = (await call("play_join")).value;
  const other = (await call("play_join")).value;
  const { value } = await call("play_act", {
    token: player.token,
    action: { kind: "shove", characterId: actorId },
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
  const read = (scope: unknown) =>
    new WorldClient(world.origin).inspectResidentBeliefs(
      async () => world.owner.credential,
      {
        version: 1,
        ...decodeBrowserScope(scope),
        actorId: decodeOpaqueId(actorId, "ObjectId"),
      },
      new AbortController().signal,
    );
  await waitForShove(town.fixture!.environment, player.personaId);
  const view = await read(world.scope);
  const name = "Guest " + player.personaId.slice(14, 20);
  const shoved = view.beliefs.filter((b) => b.revision.proposition.relation === "shoved");
  expect(shoved).toMatchObject([
    {
      words: expect.stringContaining(name),
      revision: {
        confidence: 9000,
        deed: { source: "seen", doer: { personId: player.personaId } },
      },
      perceptions: [{ modality: "sight", eventType: "visitor.use" }],
    },
  ]);
  expect(view.regard).toContainEqual(
    expect.objectContaining({
      personId: player.personaId,
      name,
      response: "avoid",
      wrongs: [shoved[0]!.revision.beliefId],
    }),
  );
  expect(JSON.stringify(view)).not.toContain(other.personaId);
  const solo = (await call("play_start", { entry: "one" })).value;
  const acted = await call("play_act", {
    token: solo.token,
    action: { kind: "shove", characterId: actorId },
  });
  expect(acted.value.outcome).toMatchObject({ status: "committed" });
  await waitForShove(town.fixture!.environment, solo.personaId);
  const privateView = await read(solo.world);
  expect(privateView.regard).toContainEqual(
    expect.objectContaining({ personId: solo.personaId, response: "avoid" }),
  );
  expect(JSON.stringify(privateView)).not.toContain(player.personaId);
  expect(privateView.beliefs.map((b) => b.revision.beliefId)).not.toContain(
    shoved[0]!.revision.beliefId,
  );
  expect(
    JSON.parse(
      await adminSql(
        town.fixture!.environment,
        `SELECT json_agg(json_build_object('principal_id',principal_id,'decision',decision,'reason_code',reason_code) ORDER BY access_id) FROM clockgrove.inspector_accesses WHERE subject='decision-cognition' AND entry_id='["resident","beacon.master"]'`,
      ),
    ),
  ).toMatchObject([
    { principal_id: world.owner.principalId, decision: "deny" },
    { principal_id: world.player.principalId, decision: "deny" },
    { principal_id: world.owner.principalId, decision: "allow", reason_code: "served" },
    { principal_id: world.owner.principalId, decision: "allow", reason_code: "served" },
  ]);
});
