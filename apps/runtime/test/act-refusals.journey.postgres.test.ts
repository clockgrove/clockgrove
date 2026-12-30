// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: What an act asks before its place refuses it with the same status, reason and
//   precedence whatever way it is asked, and an exact retry gets its first answer through all of it
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const PLAYER = "WHERE principal_id = 'principal-runtime'";
const BAN = `UPDATE clockgrove.world_memberships SET banned_at = now(), revoked_at = now() ${PLAYER}`;
const UNBAN = `UPDATE clockgrove.world_memberships SET banned_at = NULL, revoked_at = NULL ${PLAYER}`;
const lifecycle = (status: string) => `UPDATE clockgrove.worlds SET lifecycle_status = '${status}'`;
const epoch = (by: string) =>
  `UPDATE clockgrove.timeline_partitions SET routing_epoch = routing_epoch ${by}`;

it.skipIf(isNativeWorldOwnerChild())(
  "owns a native runtime and disposable PostgreSQL",
  async () => {
    await runNativeWorldOwnerProcess("apps/runtime/test/act-refusals.journey.postgres.test.ts");
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "an act is refused by the first question that refuses it, and a retry is answered before them",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      let acts = 0;
      const send = (key: string, overrides = {}, rainIntensity = 0) =>
        owner.submit(
          {
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity },
          },
          overrides,
        );
      const act = (overrides = {}) => send(`refused-${++acts}`, overrides);
      const first = await send("answered-first");
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const retried = async () => expect(await send("answered-first")).toEqual(first);
      const committed = () =>
        owner.sql("SELECT count(*) FROM clockgrove.command_receipts WHERE status = 'committed'");
      const before = await committed();

      // Paused: refused with the mode and its reason.
      const { tenantId, worldId, timelineId, spaceId } = owner.scope;
      await owner.sql(`INSERT INTO clockgrove.world_modes
        (tenant_id, world_id, timeline_id, space_id, mode, reason, principal_id)
        VALUES ('${tenantId}', '${worldId}', '${timelineId}', '${spaceId}', 'paused', 'resting', 'principal-runtime')`);
      const paused = {
        status: 409,
        body: { error: "world_mode_refused", mode: "paused", reason: "resting" },
      };
      expect(await act()).toEqual(paused);
      await retried();

      // A revoked right goes before the mode, a ban before both, a world not ready before them all.
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants = array_remove(grants, 'runtime:world-command') ${PLAYER}`,
      );
      const denied = await act();
      expect([
        denied.status,
        JSON.stringify(denied.body).includes("runtime-grant-missing"),
      ]).toEqual([403, true]);
      await retried();
      await owner.sql(BAN);
      expect(await act()).toEqual({
        status: 401,
        body: { error: "authentication_refused", reason: "membership-banned" },
      });
      await retried();
      await owner.sql(lifecycle("initializing"));
      const unready = { status: 409, body: { error: "world_not_ready" } };
      expect(await act()).toEqual(unready);
      await retried();
      await owner.sql(`${lifecycle("ready")}; ${UNBAN};
        UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-command') ${PLAYER};
        UPDATE clockgrove.world_modes SET mode = 'active', reason = NULL`);

      // The same command ID with other words is a reuse, not a retry.
      expect(await send("answered-first", {}, 500)).toEqual({
        status: 409,
        body: { error: "command_id_reused" },
      });

      // A route changed since the caller read it conflicts, and its retry is still answered.
      await owner.sql(epoch("+ 1"));
      expect(await act()).toEqual({
        status: 409,
        body: { error: "world_command_conflict", kind: "routing-epoch" },
      });
      await retried();
      await owner.sql(epoch("- 1"));

      // A place that is gone, for a caller whose right to it stands.
      await owner.sql("UPDATE clockgrove.timelines SET state = 'archived'");
      expect(await act()).toEqual({ status: 404, body: { error: "space_not_found" } });
      await owner.sql("UPDATE clockgrove.timelines SET state = 'active'");

      // One question fails: a new act is refused, and a retry is answered before it is asked.
      const mode = "EXECUTE ON FUNCTION clockgrove.world_mode(text, text, text, text)";
      await owner.sql(`REVOKE ${mode} FROM clockgrove_runtime`);
      expect(await act()).toEqual({ status: 500, body: { error: "world_command_failed" } });
      await retried();
      await owner.sql(`GRANT ${mode} TO clockgrove_runtime`);

      // The questions cannot be asked: refused as a server failure, with nothing written.
      const tenants = "SELECT ON clockgrove.tenant_principals";
      await owner.sql(`REVOKE ${tenants} FROM clockgrove_runtime`);
      expect(await act()).toEqual({ status: 500, body: { error: "world_command_failed" } });
      await owner.sql(`GRANT ${tenants} TO clockgrove_runtime`);
      expect(await committed()).toBe(before);
      expect((await act()).status).toBe(200);
    });
  },
  120_000,
);
