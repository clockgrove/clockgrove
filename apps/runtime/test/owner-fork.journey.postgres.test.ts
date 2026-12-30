// test-tier: 1
// test-seconds: 10
// test-claim: Town owners and private starters open copies with their ordinary rights. A player in town and a visiting town owner in private cannot.
// test-reason: Uses the signed HTTP route, private-world birth, and PostgreSQL publication policy.
import { expect, it } from "vitest";
import { OWNER_CEILING, OWNER_GRANTS } from "../local/hosted-fixture.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("checks the town owner or the actual private starter on open and retry", async () => {
  await runNativeWorldOwnerJourney(
    "fixture",
    async (town) => {
      const mine = await startPrivateWorld(town, true);
      const publicWorld = await privateWorld(town, town.scope);
      await town.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['${OWNER_GRANTS.join("','")}'],
      privacy_ceiling='${JSON.stringify({ version: 1, allowedCategories: OWNER_CEILING })}'
      WHERE world_id='${town.scope.worldId}' AND principal_id='principal-runtime'`);
      for (const world of [publicWorld, mine]) {
        const personal = world === mine;
        const credential = personal ? PERSON : "local-reader-session";
        const other = personal ? "local-reader-session" : PERSON;
        const command = await world.act("visitor.join", {}, credential);
        const settled = await town.request(
          `/scene/rule-passes?${new URLSearchParams(world.scope)}`,
          null,
        );
        expect(settled.body).toEqual({ settled: true });
        const journalPosition = await town.sql(`SELECT min(journal_position) FROM clockgrove.events
        WHERE command_id='${command}' AND privacy_class='public_scene'`);
        const forkRequestId = personal ? "mine" : "town";
        const open = (who: string) =>
          world.post("previews/fork", { forkRequestId, journalPosition }, who);
        expect((await open(other)).status).toBe(403);
        const copy = await open(credential);
        expect(
          copy.status,
          JSON.stringify({
            forkRequestId,
            journalPosition,
            response: copy.body,
            audit: await town.sql(
              `SELECT string_agg(reason_code,',') FROM clockgrove.inspector_accesses WHERE subject='journal'`,
            ),
          }),
        ).toBe(200);
        expect(copy.body).toEqual({
          ...world.scope,
          timelineId: expect.stringMatching(/^branch:/),
        });
        expect((await open(other)).status).toBe(403);
        expect((await open(credential)).body).toEqual(copy.body);
        const recorded = JSON.parse(
          await town.sql(
            `SELECT inputs FROM clockgrove.authority_decisions WHERE command_id='trusted:fork:${forkRequestId}'`,
          ),
        );
        expect(recorded.principalId).toBe(personal ? "principal-outsider" : "principal-runtime");
        expect(recorded.grants).not.toContain("runtime:world-author");
        expect(recorded.privacyCeiling.allowedCategories).not.toContain("private_cognition");
      }
    },
    { ruleExecution: "on", modelRoutes: false },
  );
});
