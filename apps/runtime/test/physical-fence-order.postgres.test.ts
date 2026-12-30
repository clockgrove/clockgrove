// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A turn admission's death fence and a concurrent command on its partition lock in one
//   order and both commit
import { executeWorldCommand } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  PostgreSqlWorldCommandJournal,
  WebCryptoKeyring,
  WORLD_COMMAND_TIMEOUTS,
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

it("a turn admission's death fence and a command on its partition both commit", async () => {
  const deadline = Date.now() + 20_000;
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-fence");
    const sql = truthOf(fixture);
    const { tenantId, worldId, timelineId } = world.birth.world;
    const { partitionId, spaceId } = provisioned.partition.route;
    await sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('${tenantId}','${worldId}','${timelineId}','${spaceId}','principal-fence',
        'membership-fence','persona-fence',ARRAY['member'],ARRAY['runtime:world-command'],
        '{"version":1,"allowedCategories":["public_scene","conversation"]}',statement_timestamp());
      INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('${tenantId}','fence-session','principal-fence','persona-fence');
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      VALUES ('${tenantId}','fence-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.keeper','cognitive')`);
    const participant = {
      ...provisioned.authorization,
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
      personaId: decodeOpaqueId("persona-fence", "WorldPersonaId"),
    };
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const backend = async (client: PostgreSqlClient) =>
      Number(
        ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid,
      );
    const waitsOn = async (waiter: number, holder: number) => {
      while ((await sql(`SELECT ${holder}=ANY(pg_blocking_pids(${waiter}))`)) !== "t")
        if (Date.now() >= deadline) throw new Error(`backend ${waiter} never waited on ${holder}`);
    };
    // The turn's admission fences physical death, then inserts its input artifact, whose foreign
    // key key-shares the partition head. Hold it between the two while a command begins.
    const fenced = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const turn = withClient(fixture.environment, async (client) => {
      const pid = await backend(client);
      let held = false;
      const holding: PostgreSqlClient = {
        async query(text, values) {
          if (!held && text.includes("INSERT INTO clockgrove.artifact_references")) {
            held = true;
            fenced.resolve(pid);
            await release.promise;
          }
          return client.query(text, values);
        },
      };
      return new PostgreSqlConversationStore(
        holding,
        new PostgreSqlArtifactStore(holding, { keyring }),
      ).acceptTurn(participant, {
        scope: decodeBrowserScope({ tenantId, worldId, timelineId, spaceId }),
        sessionId: "fence-session",
        messageId: "fenced",
        text: "Still here?",
      });
    });
    void turn.catch(() => undefined);
    const turnPid = await Promise.race([fenced.promise, turn.then(() => 0)]);
    expect(turnPid).not.toBe(0);
    const now = BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states"));
    const commandPid = Promise.withResolvers<number>();
    const command = withClient(fixture.environment, async (client) => {
      commandPid.resolve(await backend(client));
      return executeWorldCommand(
        commandRequest(provisioned, advanceCommand(world, "fence-order", now + 60_000n, null)),
        {
          // The command waits on the held fence until the test sees it blocked and releases the
          // turn; on a loaded host that can outlast the production 3 s lock timeout (55P03).
          journal: new PostgreSqlWorldCommandJournal(
            client,
            undefined,
            {},
            {
              ...WORLD_COMMAND_TIMEOUTS,
              lockTimeoutMs: 20_000,
            },
          ),
          behavior: provisioned.behavior,
        },
      );
    });
    void command.catch(() => undefined);
    // begin_command waits on the turn's fence; the turn then key-shares the head it fenced.
    try {
      await waitsOn(await commandPid.promise, turnPid);
    } finally {
      // Never leave the paused turn holding its connection if the wait fails.
      release.resolve();
    }
    expect((await turn).fiber?.messageId).toBe("fenced");
    expect((await command).outcome).toBe("committed");
  });
});
