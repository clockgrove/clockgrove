// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Canonical death dispatch atomically locks actor sessions once
import {
  computePayloadHash,
  encodePartitionState,
  executeWorldCommand,
  inspectCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  openWakeSession,
  PostgreSqlActivations,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  PostgreSqlDispatchStore,
  PostgreSqlGuideSharing,
  PostgreSqlJournal,
  PostgreSqlJournalRangeSource,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlWorldCommandJournal,
  readActorHousehold,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { publicRecordedWhy } from "../src/inspector.js";
import { catchUpDeath } from "../src/perceptions.js";
import { journalRequest, openJournalDatabase, run } from "./journal-request.js";
import { decodeStored, replaceStoredState, storedState } from "./stored-state.js";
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
    const json = async (query: string) => JSON.parse(await sql(query));
    const expectSql = async (query: string, expected: string) =>
      expect(await sql(query)).toBe(expected);
    const expectRefusal = (attempt: Promise<unknown>) =>
      expect(attempt).rejects.toMatchObject({ code: "conversation_not_active" });
    const { tenantId, worldId, timelineId } = world.birth.world;
    const { partitionId, spaceId } = provisioned.partition.route;
    await sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('${tenantId}','${worldId}','${timelineId}','${spaceId}','principal-lifecycle',
        'membership-lifecycle','persona-lifecycle',ARRAY['member'],ARRAY['runtime:world-command'],
        '{"version":1,"allowedCategories":["public_scene","conversation"]}',statement_timestamp())`);
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      SELECT '${tenantId}',s,'principal-lifecycle','persona-lifecycle'
      FROM (VALUES ('death-session'),('living-session')) sessions(s);
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      SELECT '${tenantId}',s,'${worldId}','${timelineId}','${partitionId}','${spaceId}',a,'cognitive'
      FROM (VALUES ('death-session','fixture.keeper'),('living-session','fixture.dependent')) sessions(s,a)`);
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
    const privateParticipant = {
      ...participant,
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["conversation", "private_cognition"],
      }),
    };
    const birth = await json(`SELECT json_build_object('eventId',event_id,'commandId',command_id,
      'authorityDecisionId',attribution->>'authorityDecisionId') FROM clockgrove.events WHERE event_type='WorldGenesisCreated'`);
    const shared = {
      shareId: "existing-share",
      documentId: "existing-guide",
      version: 1,
      audienceActorIds: ["fixture.dependent"],
      recipientActorIds: ["fixture.dependent"],
      provenance: {
        ownerActorId: "fixture.keeper",
        acquisition: "document-tool",
        epistemic: "direct",
        sources: [{ kind: "event", id: birth.eventId, revision: 1 }],
        policyVersion: "guide-sharing-v1",
        modelVersion: "sealed-talk-proposal",
      },
    };
    await sql(`INSERT INTO clockgrove.cognitive_events
      (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
      VALUES ('${tenantId}','${worldId}','${timelineId}','fixture.keeper',1,'existing-share','FieldGuideShared',1,0,'private_cognition',
        '${JSON.stringify(shared)}','${computePayloadHash(shared)}','system:world:${worldId}','${birth.commandId}','${birth.authorityDecisionId}')`);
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
      expectRefusal(
        withClientTransaction(client, { authorization: participant }, () =>
          openWakeSession(client, participant, { tenantId, sessionId: "death-session" }, 1),
        ),
      );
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
      const activations = new PostgreSqlActivations(client);
      for (const config of [
        configuration,
        {
          ...configuration,
          id: "death-subscription",
          origin: "actor" as const,
          kind: "subscription" as const,
          eventType: "movement.completed",
        },
      ])
        await activations.configure(address, config, options);
      const accepted = await store.acceptTurn(participant, {
        scope,
        sessionId: "death-session",
        messageId: "interrupted",
        text: "An unfinished question",
      });
      let interrupted = (await store.claimTurn(
        participant,
        accepted.fiber!,
        "interrupted-owner",
        1,
      ))!;
      interrupted = (await store.assembleTurn(participant, interrupted))!;
      interrupted = (await store.advanceTurn(participant, interrupted, "model_running"))!;
      return (await store.answerTurn(participant, interrupted, {
        text: "An unfinished guide proposal",
        command: {
          capability: "guide.revoke",
          input: { shareId: shared.shareId },
        },
      }))!;
    });
    const admittedSubmission = Promise.withResolvers<void>();
    const resumeSubmission = Promise.withResolvers<void>();
    const unfinishedSubmission = withClient(fixture.environment, async (client) => {
      const proposal = await json(
        "SELECT proposal FROM clockgrove.field_guide_operations WHERE message_id='interrupted'",
      );
      return conversations(client).recordCommand(participant, pending, async () => {
        admittedSubmission.resolve();
        await resumeSubmission.promise;
        const result = await withClient(fixture.environment, (writer) =>
          new PostgreSqlGuideSharing(writer).execute(privateParticipant, {
            ...scope,
            actorId: pending.actorId,
            sessionId: pending.sessionId,
            messageId: pending.messageId,
            proposal,
          }),
        );
        expect(result).toMatchObject({ status: "refused", code: "conversation_not_active" });
        return { capability: "guide.revoke", commandId: null, ...result };
      });
    });
    void unfinishedSubmission.catch(() => undefined);
    try {
      await Promise.race([admittedSubmission.promise, unfinishedSubmission]);
      await sql(`INSERT INTO clockgrove.actor_activations
      (tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
       configuration_id,reason,evidence,session_id,message_id,input,status,outcome)
      SELECT '${tenantId}','${worldId}','${timelineId}','${spaceId}','fixture.keeper',
        'death-' || receipt.status,'death-' || receipt.status,'principal-lifecycle','death-wake',
        '{"kind":"operator","commandId":"before-death"}','operator request','death-session',
        'activation:death-' || receipt.status,'Consider the world',receipt.status,receipt.outcome
      FROM (VALUES ('pending','admitted'),('deferred','policy_denied')) AS receipt(status,outcome)`);
      const receiptDispositions = async () =>
        await json(`SELECT jsonb_agg(jsonb_build_array(causal_root,status,outcome) ORDER BY causal_root)
          FROM clockgrove.actor_activations WHERE actor_id='fixture.keeper'`);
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
                      "death-session",
                    );
                  });
                  raced = Promise.all([
                    raced,
                    cancellation.then((result) => expect(result).toBe("not_found")),
                  ]);
                  while (
                    (await sql(`SELECT cardinality(pg_blocking_pids(${cancellationPid}))>0`)) !==
                    "t"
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
          // The termination reaches this client asynchronously: closing before it arrives would
          // end the session cleanly, so the next statement surfaces it (#1412).
          await client.query("SELECT 1");
          return committed;
        }),
      ).rejects.toMatchObject({ code: "57P01" });
      expect(committedOutcome).toBe("committed");
      await expectSql(
        "SELECT payload->>'lifecycleActorId' FROM clockgrove.events WHERE event_type='lifecycle.died' ORDER BY partition_sequence LIMIT 1",
        "fixture.keeper",
      );
      expect(await sessionState("death-session")).toBe("active");
      await withClient(fixture.environment, async (client) => {
        await expectRefusal(conversations(client).open(participant, openRequest));
        await expectRefusal(
          conversations(client).acceptTurn(participant, {
            scope,
            sessionId: "death-session",
            messageId: "after-death-before-consumption",
            text: "Too late",
          }),
        );
        await expectRefusal(
          new PostgreSqlActivations(client).configure(address, configuration, options),
        );
        await expectWakeRefusal(client);
      });
      await withClient(fixture.environment, async (client) => {
        const deleting = new PostgreSqlActivations({
          query: async (text, values) => {
            // Delete after the physical fence, in admission's transaction; refusal rolls it back.
            if (text.includes("AS participant")) {
              await client.query(
                "UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE session_id='death-session'",
              );
              const physical = await client.query(
                `SELECT ${storedState()} AS stored FROM clockgrove.partition_states WHERE partition_id=$1`,
                [partitionId],
              );
              const document = decodeStored((physical.rows[0] as { stored: unknown }).stored);
              const state = { ...document.state };
              const owner = (entry: { objectId: string }) => entry.objectId === address.actorId;
              const survivor = (entry: { objectId: string }) => !owner(entry);
              const dead = state.lifecycle!.entries.find(owner)!;
              const { archetypeId } = state.entities.find(owner)!;
              expect(dead.death).not.toBeNull();
              // Model birth compaction; the admission refusal rolls this back too.
              state.entities = state.entities.filter(survivor);
              state.lifecycle = {
                ...state.lifecycle!,
                entries: state.lifecycle!.entries.filter(survivor),
                lineage: [
                  ...(state.lifecycle!.lineage ?? []),
                  { ...dead, archetypeId, gestation: null, death: dead.death! },
                ],
              };
              await client.query(
                replaceStoredState(
                  partitionId,
                  encodePartitionState({ ...document, state, schedules: [] }),
                ),
              );
            }
            const result = await client.query(text, values);
            if (text.includes("AS participant"))
              expect(result.rows[0]).toEqual({ living: false, participant: false });
            return result;
          },
        });
        const wakes = await sql(
          "SELECT period_wakes FROM clockgrove.actor_activation_policies WHERE actor_id='fixture.keeper'",
        );
        for (const causalRoot of ["death-deferred", "fresh-deleted-alarm"])
          await expectRefusal(
            deleting.admit(address, {
              configurationId: configuration.id,
              causalRoot,
              evidence: "operator request",
              reason: { kind: "operator", commandId: "after-death" },
            }),
          );
        expect(await receiptDispositions()).toEqual(beforeConsumption);
        await expectSql(
          "SELECT period_wakes FROM clockgrove.actor_activation_policies WHERE actor_id='fixture.keeper'",
          wakes,
        );
        expect(await sessionState("death-session")).toBe("active");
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
        await expectSql(
          "SELECT count(*) FROM clockgrove.event_dispatches WHERE dispatch_id='death-lock:dispatch:world-reactions' AND consumed_at IS NOT NULL",
          "0",
        );
        expect(await receiptDispositions()).toEqual(beforeConsumption);
        await sql("DROP TRIGGER fail_death_consumption ON clockgrove.event_dispatches");
        expect(await consume()).toBe("consumed");
        resumeSubmission.resolve();
        expect(await unfinishedSubmission).toMatchObject({ phase: "committing" });
        await expectSql(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type='FieldGuideShareRevoked'",
          "0",
        );
        await expectSql(
          "SELECT covered_sequence >= (SELECT max(partition_sequence) FROM clockgrove.events WHERE command_id='death-lock') FROM clockgrove.perception_cursors",
          "t",
        );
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
            "death-session",
          ),
        ).toBe("not_found");
        const afterConsumption = [
          ["death-deferred", "completed", "actor_dead"],
          ["death-pending", "completed", "actor_dead"],
        ];
        expect(await receiptDispositions()).toEqual(afterConsumption);
        expect(
          await json(`SELECT json_build_array(configurations->0->>'enabled',
          configurations->0->>'deathDisposition',
          (SELECT count(*) FROM jsonb_array_elements(configurations) c WHERE c->>'id'='death-subscription'
            AND c->>'enabled'='false' AND c->>'deathDisposition'='actor_dead'))
          FROM clockgrove.actor_activation_policies WHERE actor_id='fixture.keeper'`),
        ).toEqual(["false", "actor_dead", 1]);
        expect(await sessionState("living-session")).toBe("active");
        expect(await sessionState("death-session")).toBe("locked");
        await expectWakeRefusal(client);
        await expectSql(
          "SELECT count(*) FROM clockgrove.conversation_sessions WHERE wake_of='death-session'",
          "0",
        );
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
          await expectRefusal(
            lockedStore.acceptTurn(participant, {
              scope,
              sessionId: "death-session",
              messageId: messageId!,
              text: text!,
            }),
          );
        for (const attempt of [
          () => lockedStore.claimTurn(participant, pending, "replacement", 1),
          () => lockedStore.advanceTurn(participant, pending, "model_running"),
          () => lockedStore.beginModelTurn(participant, { ...pending, phase: "model_running" }),
        ])
          await expectRefusal(attempt());
        expect(await lockedStore.openTurns(participant, scope, "fixture.keeper")).toEqual([]);
        const activations = new PostgreSqlActivations(client);
        const admit = (causalRoot: string) =>
          activations.admit(address, {
            configurationId: configuration.id,
            causalRoot,
            evidence: "operator request",
            reason: { kind: "operator", commandId: "after-death" },
          });
        await expectRefusal(admit("after-death"));
        await sql(
          "UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE session_id='death-session'",
        );
        await expectRefusal(admit("stale"));
        expect(await admit("death-pending")).toMatchObject({
          status: "completed",
          outcome: "actor_dead",
        });
        expect(
          await json(`SELECT json_build_array(
          (SELECT count(*) FROM clockgrove.actor_activations),
          (SELECT attempt FROM clockgrove.conversation_turn_fibers WHERE message_id='interrupted'),
          (SELECT count(*) FROM clockgrove.conversation_messages))`),
        ).toEqual([2, 1, 2]);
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
    } finally {
      resumeSubmission.resolve();
      await unfinishedSubmission.catch(() => undefined);
    }
  });
});

it("consumes a public death with private hearing evidence in the same receipt", async () => {
  const db = await openJournalDatabase(1);
  try {
    const client = db.clients[0]!;
    await db.truth(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('tenant-j-a','session','principal-j-a','listener');
      INSERT INTO clockgrove.conversation_sessions
      (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      VALUES ('tenant-j-a','session','world-j-a','timeline-j-a','partition-j-a','space-j-a','keeper','cognitive');
      INSERT INTO clockgrove.actor_activation_policies
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,configurations)
      VALUES ('tenant-j-a','world-j-a','timeline-j-a','space-j-a','keeper','principal-j-a','[{"enabled":true}]');
      INSERT INTO clockgrove.actor_activations
      (tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
       configuration_id,reason,evidence,session_id,message_id,input,status,outcome)
      VALUES ('tenant-j-a','world-j-a','timeline-j-a','space-j-a','keeper','root','activation',
       'principal-j-a','wake','{"kind":"operator","commandId":"before-death"}','operator request',
       'session','message','Consider the world','pending','admitted')`);
    const request = journalRequest("a", "death", "public_scene", [
      "public_scene",
      "operator_evidence",
    ]);
    const first = request.events[0]!;
    request.events = [
      {
        ...first,
        type: "visitor.referee",
        payload: {
          outcome: {
            confirmed: true,
            changed: true,
            mark: 3,
            reason: "strike",
            disclosure: { voiceMode: "interpreted", text: "AI decision" },
          },
        },
      },
      {
        ...first,
        eventId: "death",
        type: "lifecycle.died",
        payload: { lifecycleActorId: "keeper" },
      },
      {
        ...first,
        eventId: "command-death:event:2",
        type: "visitor.hearing",
        privacyClass: "operator_evidence",
        payload: {
          personaId: "listener",
          principalId: "principal-j-a",
          worldMembershipId: "member",
          commandId: request.command.commandId,
          spaceId: "space-j-a",
          act: "referee",
          kind: "sound-stopped",
          soundId: "fire",
          text: "The crackle stops.",
        },
      },
    ].map((event) => ({ ...event, payloadHash: computePayloadHash(event.payload) }));
    const dispatch = {
      ...request.dispatches[0],
      dispatchId: "command-death:dispatch:world-reactions",
      payload: { eventId: first.eventId, eventCount: 2 },
    };
    request.dispatches = [dispatch];
    await run(new PostgreSqlJournal(client), request);
    expect(await db.truth("SELECT canonical_event_ids FROM clockgrove.command_receipts")).toBe(
      "{event-death-j-a,death,command-death:event:2}",
    );
    const scope = decodeBrowserScope({
      tenantId: "tenant-j-a",
      worldId: "world-j-a",
      timelineId: "timeline-j-a",
      spaceId: "space-j-a",
    });
    const commandId = decodeOpaqueId(request.command.commandId, "CommandId");
    const inspect = () =>
      inspectCommand(
        {
          tenantId: scope.tenantId,
          principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
          privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
        },
        commandId,
        {
          transactions: new PostgreSqlPersistenceTransactionPort(client),
          events: (reader) =>
            new JournalRangeReader(
              new PostgreSqlJournalRangeSource(client, reader),
              JOURNAL_EVENT_REGISTRY,
            ),
        },
      );
    const view = await inspect();
    const why = await publicRecordedWhy({ scope, commandId }, view, async () => {
      throw new Error("unexpected link");
    });
    expect(why.visitorReferee).toMatchObject({ changed: true, confirmed: true });
    expect(why.grounding.citations).toEqual([
      { kind: "journal_event", eventId: "event-death-j-a", privacyClass: "public_scene" },
      { kind: "journal_event", eventId: "death", privacyClass: "public_scene" },
    ]);
    expect(view.receipt.result).toBeUndefined();
    const envelope = JSON.parse(
      await db.truth(`SELECT jsonb_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,
      'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,
      'correlationId',e.correlation_id,'payload',d.payload) FROM clockgrove.event_dispatches d
      JOIN clockgrove.events e ON e.tenant_id=d.tenant_id AND e.event_id=d.event_id`),
    );
    const store = new PostgreSqlDispatchStore(client);
    const through: bigint[] = [];
    expect(
      await store.consumeWorldReaction(envelope, async (_, __, sequence) => {
        through.push(sequence);
      }),
    ).toBe("consumed");
    expect(through).toEqual([2n]);
    expect(
      await db.truth(`SELECT state,configurations #>> '{0,enabled}',status,outcome
       FROM clockgrove.conversation_sessions CROSS JOIN clockgrove.actor_activation_policies
       CROSS JOIN clockgrove.actor_activations`),
    ).toBe("locked|false|completed|actor_dead");
    // Generic journal submissions retain every event. Visitor submissions omit hearing from result.events.
    await db.truth(`SET session_replication_role=replica;
      UPDATE clockgrove.command_receipts SET result = result #- '{events,2}' WHERE command_id='command-death'`);
    expect((await inspect()).events.map((event) => event.eventId)).toEqual([
      "event-death-j-a",
      "death",
    ]);
    await db.truth(`SET session_replication_role=replica;
      UPDATE clockgrove.command_receipts SET canonical_event_ids = ARRAY['death','event-death-j-a','command-death:event:2']
      WHERE command_id='command-death'`);
    await expect(inspect()).rejects.toMatchObject({
      name: "InspectionIntegrityError",
      reason: "events",
    });
  } finally {
    await db.close();
  }
}, 30_000);
