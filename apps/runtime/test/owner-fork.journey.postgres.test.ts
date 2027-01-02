// test-tier: 1
// test-seconds: 10
// test-claim: Town owners and private starters open copies with their ordinary rights. A player in town and a visiting town owner in private cannot. Successful reads renew only the copy, once per minute.
// test-reason: Uses the signed HTTP route, private-world birth, and PostgreSQL publication policy.
import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { WorldClient } from "../../../packages/client/src/index.js";
import { OWNER_CEILING, OWNER_GRANTS } from "../local/hosted-fixture.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { advanceCommand } from "./world-fixture.js";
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
        const sdk = new WorldClient("http://local.test", {
          fetch: (input, init) => town.fetch(new Request(input, init)),
        });
        const scope = decodeBrowserScope(world.scope);
        const point = (who: string) =>
          sdk.copyPoint(
            () => town.token(who),
            { ...scope, commandId: command },
            new AbortController().signal,
          );
        await expect(point(other)).rejects.toMatchObject({ status: 403 });
        const journalPosition = await point(credential);
        expect(journalPosition).toBe(
          await town.sql(`SELECT min(journal_position) FROM clockgrove.events
        WHERE command_id='${command}' AND privacy_class='public_scene'`),
        );
        const forkRequestId = personal ? "mine" : "town";
        const open = (who: string) =>
          world.post("previews/fork", { forkRequestId, journalPosition }, who);
        expect((await open(other)).status).toBe(403);
        const copy = await open(credential);
        expect(copy.status, JSON.stringify(copy.body)).toBe(200);
        expect(copy.body).toEqual({
          ...world.scope,
          timelineId: expect.stringMatching(/^branch:/),
        });
        expect((await open(other)).status).toBe(403);
        expect((await open(credential)).body).toEqual(copy.body);
        const branch = decodeBrowserScope(copy.body);
        if (personal) {
          const target = `WHERE timeline_id='${branch.timelineId}'`;
          const age = () =>
            town.sql(
              `UPDATE clockgrove.timelines SET copy_active_at=now()-interval '10 days' ${target}`,
            );
          const version = () => town.sql(`SELECT xmin FROM clockgrove.timelines ${target}`);
          const original = () =>
            town.sql(
              `SELECT played_at FROM clockgrove_birth.kept_worlds WHERE world_id='${branch.worldId}'`,
            );
          const before = await original();
          for (const path of ["visitors/state", "visitors/map"]) {
            await age();
            if (path === "visitors/state") {
              const stale = await version();
              expect((await world.post(path, branch, other)).status).toBe(409);
              expect(await version()).toBe(stale);
            }
            const read = async () => {
              // The visiting town owner cannot open this private copy but can read its map.
              const result = await world.post(
                path,
                branch,
                path === "visitors/map" ? other : credential,
              );
              expect(result.status, JSON.stringify(result.body)).toBe(200);
            };
            await read();
            expect(
              await town.sql(
                `SELECT copy_active_at > now()-interval '1 minute' FROM clockgrove.timelines ${target}`,
              ),
            ).toBe("t");
            const fresh = await version();
            await read();
            expect(await version()).toBe(fresh);
          }
          expect(await original()).toBe(before);
          await age();
        }
        const revision = BigInt(
          await town.sql(
            `SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${scope.timelineId}' AND space_id='${scope.spaceId}'`,
          ),
        );
        const epoch = await town.sql(
          `SELECT routing_epoch FROM clockgrove.timeline_partitions WHERE timeline_id='${scope.timelineId}' AND space_id='${scope.spaceId}'`,
        );
        const { target, ...envelope } = advanceCommand(
          town.world,
          "leave-" + forkRequestId,
          0n,
          revision,
        );
        const left = await town.submit(
          {
            ...envelope,
            target: {
              ...target,
              worldId: branch.worldId,
              timelineId: branch.timelineId,
              id: branch.worldId,
            } as typeof target,
            type: "visitor.leave",
            payload: { schemaVersion: 1 },
          },
          { ...branch, routingEpoch: epoch, authorityEpoch: epoch },
          credential,
        );
        expect(left.status, JSON.stringify(left.body)).toBe(200);
        expect(
          await town.sql(
            `SELECT copy_active_at > now()-interval '1 minute' FROM clockgrove.timelines WHERE timeline_id='${branch.timelineId}'`,
          ),
        ).toBe("t");
        expect(
          await town.sql(
            `SELECT timeline_id FROM clockgrove.events WHERE command_id='${envelope.commandId}' AND event_type='VisitorTransition'`,
          ),
        ).toBe(branch.timelineId);
        expect(
          await world.post("previews/close", { branchTimelineId: branch.timelineId }, credential),
        ).toMatchObject({ status: 200, body: branch });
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
