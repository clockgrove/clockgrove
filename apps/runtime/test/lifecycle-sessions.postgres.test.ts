import { executeWorldCommand } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  openWakeSession,
  PostgreSqlActivations,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  PostgreSqlDispatchStore,
  PostgreSqlWorldCommandJournal,
  readActorHousehold,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { catchUpDeath } from "../src/perceptions.js";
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
  // Reserve the final third of this test’s 30s timeout for cleanup and remaining assertions.
  const deadline = Date.now() + 20_000;
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-lifecycle");
    const sql = truthOf(fixture);
    const { tenantId, worldId, timelineId } = world.birth.world;
    const { partitionId, spaceId } = provisioned.partition.route;
    await sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('${tenantId}','${worldId}','${timelineId}','${spaceId}','principal-lifecycle',
        'membership-lifecycle','persona-lifecycle',ARRAY['member'],ARRAY['runtime:world-command'],
        '{"version":1,"allowedCategories":["public_scene","conversation"]}',statement_timestamp())`);
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('${tenantId}','death-session','principal-lifecycle','persona-lifecycle');
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      VALUES ('${tenantId}','death-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.keeper','cognitive')`);
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('${tenantId}','living-session','principal-lifecycle','persona-lifecycle');
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      VALUES ('${tenantId}','living-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.dependent','cognitive')`);
    const scope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
    const participant = {
      ...provisioned.authorization,
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
      personaId: decodeOpaqueId("persona-lifecycle", "WorldPersonaId"),
    };
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const conversations = (client: PostgreSqlClient) =>
      new PostgreSqlConversationStore(client, new PostgreSqlArtifactStore(client, { keyring }));
    const address = { scope, actorId: "fixture.keeper", participant };
    const configuration = {
      id: "death-wake",
      sessionId: "death-session",
      kind: "operator" as const,
      nextWakeAt: null,
      intervalMs: null,
      input: "Consider the world",
      priority: 1,
      enabled: true,
      compiledRoutine: "noop" as const,
    };
    const options = { allowModel: true, modelBudget: 10 };
    const openRequest = {
      scope,
      actorId: decodeOpaqueId("fixture.keeper", "ObjectId"),
      voiceMode: "cognitive" as const,
    };
    const sessionState = (session: string) =>
      sql(`SELECT state FROM clockgrove.conversation_sessions WHERE session_id='${session}'`);
    const originalTurn = {
      scope,
      sessionId: "death-session",
      messageId: "before-death",
      text: "Remember this",
    };
    const expectWakeRefusal = (client: PostgreSqlClient) =>
      expect(
        withClientTransaction(client, { authorization: participant }, () =>
          openWakeSession(client, participant, { tenantId, sessionId: "death-session" }, 1),
        ),
      ).rejects.toMatchObject({ code: "conversation_not_active" });
    const pending = await withClient(fixture.environment, async (client) => {
      const store = conversations(client);
      const first = await store.acceptTurn(participant, originalTurn);
      let fiber = (await store.claimTurn(participant, first.fiber!, "owner-before-death", 1))!;
      fiber = (await store.assembleTurn(participant, fiber))!;
      fiber = (await store.advanceTurn(participant, fiber, "model_running"))!;
      fiber = (await store.answerTurn(participant, fiber, { text: "A preserved reply" }))!;
      fiber = (await store.advanceTurn(participant, fiber, "committing"))!;
      fiber = (await store.commitTurn(participant, fiber))!;
      await store.endTurn(participant, fiber, "completed");
      await new PostgreSqlActivations(client).configure(address, configuration, options);
      await new PostgreSqlActivations(client).configure(
        address,
        {
          ...configuration,
          id: "death-subscription",
          origin: "actor",
          kind: "subscription",
          eventType: "movement.completed",
        },
        options,
      );
      const accepted = await store.acceptTurn(participant, {
        scope,
        sessionId: "death-session",
        messageId: "interrupted",
        text: "An unfinished question",
      });
      return (await store.claimTurn(participant, accepted.fiber!, "interrupted-owner", 1))!;
    });
    await sql(`INSERT INTO clockgrove.actor_activations
      (tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
       configuration_id,reason,evidence,session_id,message_id,input,status,outcome)
      SELECT '${tenantId}','${worldId}','${timelineId}','${spaceId}','fixture.keeper',
        'death-' || receipt.status,'death-' || receipt.status,'principal-lifecycle','death-wake',
        '{"kind":"operator","commandId":"before-death"}','operator request','death-session',
        'activation:death-' || receipt.status,'Consider the world',receipt.status,receipt.outcome
      FROM (VALUES ('pending','admitted'),('deferred','policy_denied')) AS receipt(status,outcome)`);
    const receiptDispositions = async () =>
      JSON.parse(
        await sql(`SELECT jsonb_agg(jsonb_build_array(causal_root,status,outcome) ORDER BY causal_root)
          FROM clockgrove.actor_activations WHERE actor_id='fixture.keeper'`),
      );
    const beforeConsumption = [
      ["death-deferred", "deferred", "policy_denied"],
      ["death-pending", "pending", "admitted"],
    ];
    expect(await receiptDispositions()).toEqual(beforeConsumption);
    await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
      VALUES ('${tenantId}','principal-first-session');
      INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'principal-first-session',
        'membership-first-session','persona-first-session',roles,grants,privacy_ceiling,committed_at
      FROM clockgrove.world_memberships WHERE principal_id='principal-lifecycle'`);
    let committedOutcome = "";
    await expect(
      withClient(fixture.environment, async (client) => {
        const owner = await client.query("SELECT pg_backend_pid() AS pid");
        const ownerPid = Number((owner.rows[0] as { pid: number }).pid);
        let raced: Promise<unknown> | undefined;
        const fencedClient: PostgreSqlClient = {
          async query(text, values) {
            if (text.trim().toUpperCase() === "COMMIT") {
              let openingPid = 0;
              raced = withClient(fixture.environment, async (opening) => {
                const pid = await opening.query("SELECT pg_backend_pid() AS pid");
                openingPid = Number((pid.rows[0] as { pid: number }).pid);
                return expect(
                  conversations(opening).open(
                    {
                      ...participant,
                      principalId: decodeOpaqueId("principal-first-session", "PrincipalId"),
                      personaId: decodeOpaqueId("persona-first-session", "WorldPersonaId"),
                    },
                    openRequest,
                  ),
                ).rejects.toMatchObject({ code: "conversation_not_active" });
              });
              try {
                while (
                  (await sql(`SELECT ${ownerPid}=ANY(pg_blocking_pids(${openingPid}))`)) !== "t"
                ) {
                  if (Date.now() >= deadline)
                    throw new Error("session insertion did not wait for death commit");
                }
                let cancellationPid = 0;
                const cancellation = withClient(fixture.environment, async (cancelling) => {
                  const pid = await cancelling.query("SELECT pg_backend_pid() AS pid");
                  cancellationPid = Number((pid.rows[0] as { pid: number }).pid);
                  return new PostgreSqlActivations(cancelling).actorRemove(
                    address,
                    "death-subscription",
                    "subscription",
                  );
                });
                raced = Promise.all([
                  raced,
                  cancellation.then((result) => expect(result).toBe("not_found")),
                ]);
                while (
                  (await sql(`SELECT cardinality(pg_blocking_pids(${cancellationPid}))>0`)) !== "t"
                ) {
                  if (Date.now() >= deadline)
                    throw new Error("cancellation did not wait for death commit");
                }
              } catch (error) {
                await client.query("ROLLBACK");
                await raced;
                throw error;
              }
            }
            return client.query(text, values);
          },
        };
        const committed = await executeWorldCommand(
          commandRequest(
            provisioned,
            advanceCommand(world, "death-lock", 10800000000n, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          ),
          {
            journal: new PostgreSqlWorldCommandJournal(fencedClient),
            behavior: provisioned.behavior,
          },
        );
        await raced;
        committedOutcome = committed.outcome;
        expect(await sql(`SELECT pg_terminate_backend(${ownerPid})`)).toBe("t");
        return committed;
      }),
    ).rejects.toMatchObject({ code: "57P01" });
    expect(committedOutcome).toBe("committed");
    expect(
      await sql(
        "SELECT payload->>'lifecycleActorId' FROM clockgrove.events WHERE event_type='lifecycle.died' ORDER BY partition_sequence LIMIT 1",
      ),
    ).toBe("fixture.keeper");
    expect(await sessionState("death-session")).toBe("active");
    await withClient(fixture.environment, async (client) => {
      await expect(conversations(client).open(participant, openRequest)).rejects.toMatchObject({
        code: "conversation_not_active",
      });
      await expect(
        conversations(client).acceptTurn(participant, {
          scope,
          sessionId: "death-session",
          messageId: "after-death-before-consumption",
          text: "Too late",
        }),
      ).rejects.toMatchObject({ code: "conversation_not_active" });
      await expect(
        new PostgreSqlActivations(client).configure(address, configuration, options),
      ).rejects.toMatchObject({ code: "conversation_not_active" });
      await expectWakeRefusal(client);
    });
    const raw =
      await sql(`SELECT jsonb_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,
      'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,
      'correlationId',e.correlation_id,'payload',d.payload) FROM clockgrove.event_dispatches d
      JOIN clockgrove.events e ON e.tenant_id=d.tenant_id AND e.event_id=d.event_id
      WHERE d.dispatch_id='death-lock:dispatch:world-reactions'`);
    const envelope = JSON.parse(raw);
    await withClient(fixture.environment, async (client) => {
      const store = new PostgreSqlDispatchStore(client);
      const consume = () =>
        store.consumeWorldReaction(
          envelope,
          catchUpDeath(client, new PostgreSqlArtifactStore(client)),
        );
      await sql(
        "CREATE FUNCTION clockgrove.fail_death_consumption() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'death-consumption-fault' USING ERRCODE='CG999'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_death_consumption BEFORE UPDATE ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.fail_death_consumption()",
      );
      await expect(consume()).rejects.toMatchObject({ code: "CG999" });
      expect(await sessionState("death-session")).toBe("active");
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions' AND consumed_at IS NOT NULL",
        ),
      ).toBe("0");
      expect(await receiptDispositions()).toEqual(beforeConsumption);
      await sql("DROP TRIGGER fail_death_consumption ON clockgrove.event_dispatches");
      expect(await consume()).toBe("consumed");
      expect(
        await sql(
          "SELECT covered_sequence >= (SELECT max(partition_sequence) FROM clockgrove.events WHERE command_id='death-lock') FROM clockgrove.perception_cursors",
        ),
      ).toBe("t");
      const household = await readActorHousehold(
        client,
        {
          tenantId: scope.tenantId,
          principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
          privacyCeiling: decodePrivacyCeiling({
            version: 1,
            allowedCategories: ["public_scene", "private_cognition"],
          }),
        },
        { scope, actorId: openRequest.actorId },
      );
      expect(
        household.edges.filter((e) => e.kind === "subjective").map((e) => e.relationship.cause),
      ).toEqual(["owner-death", "owner-death", "owner-death"]);
      expect(
        await new PostgreSqlActivations(client).actorRemove(
          address,
          "death-subscription",
          "subscription",
        ),
      ).toBe("not_found");
      const afterConsumption = [
        ["death-deferred", "completed", "actor_dead"],
        ["death-pending", "completed", "actor_dead"],
      ];
      expect(await receiptDispositions()).toEqual(afterConsumption);
      expect(
        await sql(
          "SELECT configurations->0->>'enabled' FROM clockgrove.actor_activation_policies WHERE actor_id='fixture.keeper'",
        ),
      ).toBe("false");
      expect(
        await sql(
          "SELECT configurations->0->>'deathDisposition' FROM clockgrove.actor_activation_policies WHERE actor_id='fixture.keeper'",
        ),
      ).toBe("actor_dead");
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.actor_activation_policies p, jsonb_array_elements(p.configurations) c WHERE p.actor_id='fixture.keeper' AND c->>'id'='death-subscription' AND c->>'enabled'='false' AND c->>'deathDisposition'='actor_dead'",
        ),
      ).toBe("1");
      expect(await sessionState("living-session")).toBe("active");
      expect(await sessionState("death-session")).toBe("locked");
      await expectWakeRefusal(client);
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.conversation_sessions WHERE wake_of='death-session'",
        ),
      ).toBe("0");
      const lockedStore = conversations(client);
      const committedRetry = await lockedStore.acceptTurn(participant, originalTurn);
      expect(committedRetry.receipt?.reply.text).toBe("A preserved reply");
      const transcript = await lockedStore.read(participant, scope, "death-session", 0, 100);
      expect(transcript.session.state).toBe("locked");
      expect(transcript.messages.map((message) => message.text)).toEqual([
        "Remember this",
        "A preserved reply",
      ]);
      expect(
        (await lockedStore.list(participant, scope)).map((session) => session.sessionId).sort(),
      ).toEqual(["death-session", "living-session"]);
      for (const [messageId, text] of [
        ["new-after-death", "New question"],
        ["interrupted", "An unfinished question"],
      ])
        await expect(
          lockedStore.acceptTurn(participant, {
            scope,
            sessionId: "death-session",
            messageId: messageId!,
            text: text!,
          }),
        ).rejects.toMatchObject({ code: "conversation_not_active" });
      await expect(
        lockedStore.claimTurn(participant, pending, "replacement", 1),
      ).rejects.toMatchObject({ code: "conversation_not_active" });
      await expect(
        lockedStore.advanceTurn(participant, pending, "model_running"),
      ).rejects.toMatchObject({ code: "conversation_not_active" });
      await expect(
        lockedStore.beginModelTurn(participant, { ...pending, phase: "model_running" }),
      ).rejects.toMatchObject({ code: "conversation_not_active" });
      expect(await lockedStore.openTurns(participant, scope, "fixture.keeper")).toEqual([]);
      const activations = new PostgreSqlActivations(client);
      const admit = (causalRoot: string) =>
        activations.admit(address, {
          configurationId: configuration.id,
          causalRoot,
          evidence: "operator request",
          reason: { kind: "operator", commandId: "after-death" },
        });
      await expect(admit("after-death")).rejects.toMatchObject({ code: "conversation_not_active" });
      await sql(
        "UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE session_id='death-session'",
      );
      await expect(admit("stale")).rejects.toMatchObject({ code: "conversation_not_active" });
      expect(await admit("death-pending")).toMatchObject({
        status: "completed",
        outcome: "actor_dead",
      });
      expect(await sql("SELECT count(*) FROM clockgrove.actor_activations")).toBe("2");
      expect(
        await sql(
          "SELECT attempt FROM clockgrove.conversation_turn_fibers WHERE message_id='interrupted'",
        ),
      ).toBe("1");
      expect(await sql("SELECT count(*) FROM clockgrove.conversation_messages")).toBe("2");
      const living = { ...address, actorId: "fixture.dependent" };
      await activations.configure(
        living,
        { ...configuration, sessionId: "living-session" },
        options,
      );
      await sql(
        "UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE session_id='living-session'",
      );
      expect(
        await activations.admit(living, {
          configurationId: configuration.id,
          causalRoot: "deleted",
          evidence: "operator request",
          reason: { kind: "operator", commandId: "deleted" },
        }),
      ).toMatchObject({ status: "noop", outcome: "compiled_noop" });
      expect((await activations.configurations(living))[0]?.enabled).toBe(false);
      const at = await sql(
        "SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions'",
      );
      expect(await consume()).toBe("duplicate");
      expect(await receiptDispositions()).toEqual(afterConsumption);
      expect(
        await sql(
          "SELECT consumed_at::text FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions'",
        ),
      ).toBe(at);
    });
  });
});
