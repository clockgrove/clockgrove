// test-tier: 0
// test-seconds: 10
// test-claim: A shared carry is a departure to whoever follows one of its bearers and an arrival to whoever
//   waits where it goes, and the recorded journey replays to the same state.
import { verifyPartitionReplay } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore, type PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const person = (name: string) => ({
  principalId: decodeOpaqueId(name, "PrincipalId"),
  worldMembershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
  personaId: decodeOpaqueId(`${name}-persona`, "WorldPersonaId"),
});
const [ada, bo, cal, dee] = [person("reader"), person("bo"), person("cal"), person("dee")];

it("follows and meets players who carry a thing together", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, target, route, authorization } = await visitorFixture(fixture, "bearing");
    for (const { principalId, worldMembershipId, personaId } of [bo, cal, dee])
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${principalId}');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'${principalId}','${worldMembershipId}','${personaId}',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const act = async (key: string, by: typeof ada, input?: string | object, type?: string) => {
      const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const answer = await submit(key, input, input === undefined ? null : revision, by, type);
      expect(answer.value).not.toHaveProperty("refusal");
      return answer.events.map(({ type }) => type);
    };
    const stand = (key: string, by: typeof ada, instruction: object) =>
      act(key, by, { instruction }, "visitor.stand");
    const recorded = async (key: string) =>
      JSON.parse(
        await sql(
          `SELECT json_agg(json_build_array(event_type,principal_id,causation_id,coalesce(payload->>'spaceId',payload->>'ended')) ORDER BY partition_sequence) FROM clockgrove.events WHERE command_id='${key}'`,
        ),
      );
    for (const by of [ada, bo, cal, dee]) await act(`${by.principalId}-here`, by);
    await act("dee-up", dee, "north");
    const wait = { kind: "wait", perception: "arrival" };
    await stand("watch", dee, wait);
    // Cal is carried into the room with Bo, so nobody arrives where Cal waits.
    await stand("bearer-waits", cal, wait);
    await stand("walk", ada, { kind: "follow", personaId: bo.personaId });
    const lift = { objectId: "beacon.chest" };
    const commons = "visitor.commons";
    await act("ask", bo, { action: { kind: "lift", personId: cal.personaId, ...lift } }, commons);
    const yes = { kind: "accept", personId: bo.personaId, help: "lift", ...lift };
    await act("agree", cal, { action: yes }, commons);

    // The receipt of whoever leads tells nothing of what the others' instructions did.
    expect(await act("carry", bo, "north")).toEqual(["lift.carried"]);
    expect(await recorded("carry")).toEqual([
      ["lift.carried", "bo", null, null],
      ["visitor.standing", "dee", "watch:event:0", "Someone arrived."],
      ["VisitorTransition", "reader", "walk:event:0", "beacon.gallery"],
    ]);
    // Ada goes with Bo when Cal leads as well.
    await act("back", cal, "south");
    expect(await recorded("back")).toEqual([
      ["lift.carried", "cal", null, null],
      ["VisitorTransition", "reader", "walk:event:0", "beacon.hall"],
    ]);

    await withClient(fixture.environment, async (client: PostgreSqlClient) => {
      const verifier = {
        ...authorization,
        principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
      };
      const replay = await verifyPartitionReplay(
        verifier,
        { ...target, ...route },
        "exact",
        perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), verifier),
      );
      expect(replay.mismatches).toEqual([]);
    });
  });
});
