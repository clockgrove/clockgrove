import { executeWorldCommand } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  openWakeSession,
  PostgreSqlDispatchStore,
  PostgreSqlWorldCommandJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("a committed death locks its sessions atomically with consumption and duplicate delivery preserves the disposition", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-lifecycle");
    const sql = truthOf(fixture);
    const { tenantId, worldId, timelineId } = world.birth.world;
    const { partitionId, spaceId } = provisioned.partition.route;
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('${tenantId}','death-session','principal-lifecycle','persona-lifecycle');
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      VALUES ('${tenantId}','death-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.keeper','cognitive')`);
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('${tenantId}','living-session','principal-lifecycle','persona-lifecycle');
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      VALUES ('${tenantId}','living-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.dependent','cognitive')`);
    const result = await withClient(fixture.environment, (client) =>
      executeWorldCommand(
        commandRequest(
          provisioned,
          advanceCommand(world, "death-lock", 10800000000n, null, {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        ),
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
        },
      ),
    );
    expect(result.outcome).toBe("committed");
    expect(
      await sql(
        "SELECT payload->>'lifecycleActorId' FROM clockgrove.events WHERE event_type='lifecycle.died' ORDER BY partition_sequence LIMIT 1",
      ),
    ).toBe("fixture.keeper");
    expect(
      await sql(
        "SELECT state FROM clockgrove.conversation_sessions WHERE session_id='death-session'",
      ),
    ).toBe("active");
    const raw =
      await sql(`SELECT jsonb_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,
      'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,
      'correlationId',e.correlation_id,'payload',d.payload) FROM clockgrove.event_dispatches d
      JOIN clockgrove.events e ON e.tenant_id=d.tenant_id AND e.event_id=d.event_id
      WHERE d.dispatch_id='death-lock:dispatch:world-reactions'`);
    const envelope = JSON.parse(raw);
    await withClient(fixture.environment, async (client) => {
      const store = new PostgreSqlDispatchStore(client);
      await sql(
        "CREATE FUNCTION clockgrove.fail_death_consumption() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'death-consumption-fault' USING ERRCODE='CG999'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_death_consumption BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.fail_death_consumption()",
      );
      await expect(store.consumeWorldReaction(envelope)).rejects.toMatchObject({ code: "CG999" });
      expect(
        await sql(
          "SELECT state FROM clockgrove.conversation_sessions WHERE session_id='death-session'",
        ),
      ).toBe("active");
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions' AND consumed_at IS NOT NULL",
        ),
      ).toBe("0");
      await sql("DROP TRIGGER fail_death_consumption ON clockgrove.event_dispatches");
      expect(await store.consumeWorldReaction(envelope)).toBe("consumed");
      expect(
        await sql(
          "SELECT state FROM clockgrove.conversation_sessions WHERE session_id='living-session'",
        ),
      ).toBe("active");
      expect(
        await sql(
          "SELECT state FROM clockgrove.conversation_sessions WHERE session_id='death-session'",
        ),
      ).toBe("locked");
      const participant = {
        ...provisioned.authorization,
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
        personaId: decodeOpaqueId("persona-lifecycle", "WorldPersonaId"),
      };
      await expect(
        withClientTransaction(client, { authorization: participant }, () =>
          openWakeSession(client, participant, { tenantId, sessionId: "death-session" }, 1),
        ),
      ).rejects.toMatchObject({
        code: "conversation_not_active",
      });
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.conversation_sessions WHERE wake_of='death-session'",
        ),
      ).toBe("0");
      const at = await sql(
        "SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions'",
      );
      expect(await store.consumeWorldReaction(envelope)).toBe("duplicate");
      expect(
        await sql(
          "SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions'",
        ),
      ).toBe(at);
    });
  });
});
