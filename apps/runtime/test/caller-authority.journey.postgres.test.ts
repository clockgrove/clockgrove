// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9.4
// test-claim: Cold and repeated acts use no privileged login and refuse revocation, a ban,
//   an unavailable caller check or token expiry immediately
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import { fixtureIssuer } from "./living-hall-fixture.js";
import { advanceCommand, truthOf } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

needsOwnDatabaseServer(
  "it counts logins per role, preloads pg_stat_statements and revokes the caller check",
);

const ROLES = ["clockgrove_management_reader", "clockgrove_guest_admission", "clockgrove_runtime"];
const READERS = ROLES.slice(0, 2);
// Every login into the world's database, by role; the world's copy of the database keeps the trigger.
const COUNT_LOGINS = `CREATE EXTENSION pg_stat_statements;
  CREATE TABLE public.logins (role text NOT NULL);
  CREATE FUNCTION public.count_login() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog AS $$ BEGIN INSERT INTO public.logins VALUES (session_user); END $$;
  CREATE EVENT TRIGGER count_login ON login EXECUTE FUNCTION public.count_login()`;
/** Per role, `[logins, caller statements]` in the world's database since the last reset. */
const COUNTS = `SELECT json_object_agg(r, json_build_array(
    (SELECT count(*) FROM public.logins WHERE role = r),
    (SELECT coalesce(sum(calls) FILTER (WHERE query LIKE '%clockgrove.check_caller(%'), 0) FROM pg_stat_statements WHERE userid = r::regrole
      AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database()))))
  FROM unnest(ARRAY['${ROLES.join("','")}']) r`;
const PLAYER = "WHERE principal_id = 'principal-runtime'";

it.skipIf(isNativeWorldOwnerChild())(
  "owns a server whose logins and statements it counts",
  async () => {
    await runNativeWorldOwnerProcess(
      "apps/runtime/test/caller-authority.journey.postgres.test.ts",
      "fixture",
      {
        settings: ["shared_preload_libraries=pg_stat_statements"],
        prepare: async (fixture) => void (await truthOf(fixture)(COUNT_LOGINS)),
      },
    );
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "a world act checks who is asking on every call",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      let acts = 0;
      const act = (credential: string, commandId = `act-${++acts}`) =>
        owner.submit(
          {
            ...advanceCommand(owner.world, commandId, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 0 },
          },
          {},
          credential,
        );
      const accepted = async (credential: string) => {
        const response = await act(credential);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
      };
      const measured = async (credential: string) => {
        await owner.sql("TRUNCATE public.logins; SELECT pg_stat_statements_reset()");
        const response = await act(credential);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return JSON.parse(await owner.sql(COUNTS)) as Record<string, [number, number]>;
      };
      const logins = (counts: Record<string, [number, number]>) =>
        READERS.map((role) => counts[role]?.[0]);
      const statements = (counts: Record<string, [number, number]>) =>
        ROLES.reduce((sum, role) => sum + (counts[role]?.[1] ?? 0), 0);

      // Cold and repeated acts resolve the same way.
      const player = await owner.token();
      const cold = await measured(player);
      const warm = await measured(player);
      // Written past the run's console filter: the counts are the change's evidence.
      for (const [name, counts] of Object.entries({ cold, warm }))
        process.stdout.write(
          `caller-authority [logins, caller statements] ${name} ${JSON.stringify(counts)}\n`,
        );
      expect(logins(cold)).toEqual([0, 0]);
      expect(logins(warm)).toEqual([0, 0]);
      expect(statements(warm)).toBe(1);
      expect(statements(cold)).toBe(1);

      // Another caller sending the player's very act is answered as itself, never as the player.
      const own = await act(player, "isolated");
      expect(own.status).toBe(200);
      const other = await act("outsider-session-token", "isolated");
      expect(other.status).toBe(403);
      for (const id of ["principal-runtime", "membership-runtime", "persona-runtime"])
        expect(JSON.stringify(other.body)).not.toContain(id);

      // A grant revoked, restored or a ban takes effect at the very next act.
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants = array_remove(grants, 'runtime:world-command') ${PLAYER}`,
      );
      expect((await act(player)).status).toBe(403);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-command') ${PLAYER}`,
      );
      await accepted(player);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET banned_at = now(), revoked_at = now() ${PLAYER}`,
      );
      expect(await act(player)).toEqual({
        status: 401,
        body: { error: "authentication_refused", reason: "membership-banned" },
      });
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET banned_at = NULL, revoked_at = NULL ${PLAYER}`,
      );
      await accepted(player);

      // Revoke the right to verify a changed membership. A repeated token fails like a fresh one.
      await accepted(player);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-observe') ${PLAYER}`,
      );
      const check = "clockgrove.check_caller(text,text,text,text,text,text,text,text,text)";
      await owner.sql(`REVOKE EXECUTE ON FUNCTION ${check} FROM clockgrove_runtime`);
      const unconfirmed = await act(player);
      const fresh = await act(await owner.token());
      await owner.sql(`GRANT EXECUTE ON FUNCTION ${check} TO clockgrove_runtime`);
      expect(fresh).toEqual({ status: 401, body: { error: "authentication_refused" } });
      expect(unconfirmed).toEqual(fresh);
      await accepted(player);

      // A revoked identity link or principal refuses the very next act, as it refuses a fresh token.
      for (const table of ["identity_links", "principals"]) {
        await accepted(player);
        await owner.sql(`UPDATE clockgrove_management.${table} SET revoked_at = now() ${PLAYER}`);
        expect(await act(player)).toEqual({
          status: 401,
          body: { error: "authentication_refused", reason: "unmapped-identity" },
        });
        await owner.sql(`UPDATE clockgrove_management.${table} SET revoked_at = NULL ${PLAYER}`);
        await accepted(await owner.token());
      }

      // Past the former 30 s cache window the token still resolves. An expired token refuses.
      await owner.clock.advance(31_000);
      expect(logins(await measured(player))).toEqual([0, 0]);
      const short = await (await fixtureIssuer()).mint("local-subject", {
        issuedAt: Math.floor(owner.clock.now() / 1000),
        expiresIn: 5,
      });
      await accepted(short);
      expect(logins(await measured(short))).toEqual([0, 0]);
      await owner.clock.advance(6_000);
      expect(await act(short)).toEqual({
        status: 401,
        body: { error: "authentication_refused", reason: "token-expired" },
      });
    });
  },
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "a physical branch command checks the membership its fork inherits",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        // The fork reads the live timeline's rule carry, settled, as its author.
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants = grants || ARRAY['runtime:world-author'],
          privacy_ceiling = jsonb_set(privacy_ceiling, '{allowedCategories}',
            privacy_ceiling->'allowedCategories' || '["private_cognition"]'::jsonb) ${PLAYER}`);
        const live = await owner.submit({
          ...advanceCommand(owner.world, "before-cut", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 0 },
        });
        expect(live.status, JSON.stringify(live.body)).toBe(200);
        const query = new URLSearchParams(owner.scope);
        expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
          settled: true,
        });
        const { branchTimelineId } = await forkFixtureWorld(owner, "remembered-branch");
        let acts = 0;
        const act = (credential: string) => {
          const command = advanceCommand(owner.world, `branch-act-${++acts}`, 0n, null);
          return owner.submit(
            {
              ...command,
              target: { ...command.target, timelineId: branchTimelineId },
              type: "world.weather.set",
              payload: { schemaVersion: 2, rainIntensity: 0 },
            },
            { timelineId: branchTimelineId },
            credential,
          );
        };
        const player = await owner.token();
        const first = await act(player);
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        await owner.sql("TRUNCATE public.logins");
        const again = await act(player);
        expect(again.status, JSON.stringify(again.body)).toBe(200);
        expect(
          await owner.sql(
            `SELECT count(*) FROM public.logins WHERE role IN ('${READERS.join("','")}')`,
          ),
        ).toBe("0");
        // A right revoked on the live timeline refuses the next branch act.
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants = array_remove(grants, 'runtime:world-command') ${PLAYER}`,
        );
        expect((await act(player)).status).toBe(403);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
