// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 24.2
// test-claim: An author-funded preview charges only its own model calls and exhausted turns return
//   model_unavailable
import { decodeBrowserScope, decodeConversationSession } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  PostgreSqlUsageAdmission,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { TurnFibers } from "../src/actor-agent.js";
import { admitSpend } from "../src/usage-admission.js";
import { connect } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import type { NativeWorldOwner } from "./world-owner/native-harness.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/preview-model-budget.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs preview model accounting with PostgreSQL",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "charges only the fork author’s model budget for a preview turn",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await owner.sql(`UPDATE clockgrove.world_memberships
      SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe', 'runtime:world-author', 'runtime:world-inspect', 'runtime:world-operate'])),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
      WHERE timeline_id='${owner.scope.timelineId}' AND principal_id='principal-runtime'`);
        const funded = await forkAsFixtureMember(owner, "model-funded", { modelCallLimit: 3 });
        const empty = await forkAsFixtureMember(owner, "model-default");
        expect(funded.manifest.modelCallLimit).toBe(3);
        expect(empty.manifest).not.toHaveProperty("modelCallLimit");
        expect(
          (await forkAsFixtureMember(owner, "model-funded", { modelCallLimit: 3 })).manifestHash,
        ).toBe(funded.manifestHash);
        await expect(
          forkAsFixtureMember(owner, "model-funded", { modelCallLimit: 4 }),
        ).rejects.toMatchObject({ name: "ForkRefusedError", code: "fork_request_conflict" });
        await exercisePreviewModelBudget(owner, funded.branchTimelineId, empty.branchTimelineId);
      },
      { modelRoutes: false },
    );
  },
  240_000,
);

async function exercisePreviewModelBudget(owner: NativeWorldOwner, funded: string, empty: string) {
  const sessionResponse = await owner.request("/v1/runtime/conversations/create", {
    version: 1,
    ...owner.scope,
    actorId: "fixture.keeper",
  });
  expect(sessionResponse.status).toBe(200);
  const live = decodeConversationSession(sessionResponse.body);
  // The model gate operates on an existing branch session. Public branch session creation is #529.
  async function declareSession(timelineId: string, sessionId: string) {
    await owner.sql(`BEGIN;
        INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id)
          SELECT tenant_id,world_id,'${timelineId}',partition_id,space_id FROM clockgrove.conversation_sessions WHERE session_id='${live.sessionId}';
        INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,'${timelineId}',space_id,principal_id,'membership-${sessionId}',persona_id,roles,grants,privacy_ceiling,committed_at
          FROM clockgrove.world_memberships WHERE timeline_id='${live.scope.timelineId}' AND principal_id='${live.participants[0]!.principalId}';
        INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
          SELECT tenant_id,'${sessionId}',principal_id,persona_id FROM clockgrove.conversation_participants WHERE session_id='${live.sessionId}';
        INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,channel,voice_mode)
          SELECT tenant_id,'${sessionId}',world_id,'${timelineId}',partition_id,space_id,actor_id,channel,voice_mode FROM clockgrove.conversation_sessions WHERE session_id='${live.sessionId}';
        COMMIT;`);
  }
  await declareSession(funded, "funded-session");
  await declareSession(empty, "empty-session");
  const client = connect(owner.fixture.environment);
  try {
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const artifacts = new PostgreSqlArtifactStore(client, { keyring });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const store = new PostgreSqlConversationStore(
      {
        async query(sql, values) {
          if (
            sql.includes("INSERT INTO clockgrove.conversation_turn_fibers") &&
            values?.[2] === "stopped"
          ) {
            entered.resolve();
            await release.promise;
          }
          return client.query(sql, values);
        },
      },
      artifacts,
    );
    const calls: string[] = [];
    const reply = (id: string) => {
      calls.push(id);
      return {
        text: "Fixture model answer.",
        usage: { inputTokens: 1, outputTokens: 1, costMicrousd: 0, calls: 1 },
      };
    };
    const ownerFibers = new TurnFibers({
      holder: "model-budget-test",
      actorId: live.actorId,
      stores: async (op) => op(store),
      respond: async (session) => reply(session.sessionId),
      prepare: async (session, _messages, input) => ({
        reserveMicrousd: 1,
        async send(reserveFallback) {
          const primary = reply(session.sessionId);
          if (input === "Stop fallback")
            expect((await control("stop-during-primary", true)).status).toBe(200);
          if ((input === "Fallback" || input === "Stop fallback") && !(await reserveFallback!(1)))
            return { ...primary, outcomeCode: "cost_budget_exhausted" };
          return primary;
        },
      }),
      admit: (p, f, category, resource) =>
        admitSpend(async (op) => op(store), fetch, undefined, p, f, category, resource),
      capabilityRevision: () => 1,
      checkpointed: async () => {},
      durable: async (_fiber, _p, run) => run(),
    });
    const member = {
      tenantId: live.scope.tenantId,
      principalId: live.participants[0]!.principalId,
      personaId: live.participants[0]!.personaId,
      privacyCeiling: { version: 1 as const, allowedCategories: ["conversation" as const] },
    };
    const talk = async (
      timelineId: string,
      sessionId: string,
      messageId: string,
      text = "Hello",
    ) => {
      const result = await ownerFibers.talk(
        member,
        {
          scope: decodeBrowserScope({ ...live.scope, timelineId }),
          sessionId,
          messageId,
          text,
        },
        () => {},
      );
      expect(result.refused).toBeUndefined();
      return result.receipt!.reply;
    };
    await new PostgreSqlUsageAdmission(client).setBudget(
      {
        ...member,
        privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
      },
      live.scope,
      { scope: "world", category: "model_call", quantity: "calls", period: "total", limit: 1 },
    );
    expect((await talk(empty, "empty-session", "empty")).serviceOutcome).toBe("model_unavailable");
    // An ordinary turn can use the same message ID as a fixture, but keeps its origin.
    const fixtureKey = "a".repeat(64);
    const ordinary = {
      scope: decodeBrowserScope({ ...live.scope, timelineId: funded }),
      sessionId: "funded-session",
      messageId: `preview-fixture:${fixtureKey}`,
      text: "Hello",
    };
    const successful = await talk(funded, ordinary.sessionId, ordinary.messageId);
    expect(successful.serviceOutcome).toBeUndefined();
    const control = (commandId: string, stopped: boolean) =>
      owner.request("/v1/runtime/previews/activity", {
        version: 1,
        ...owner.scope,
        commandId,
        branchTimelineId: funded,
        stopped,
      });
    // Hold the final fiber insert after admission, inside its transaction.
    const accepting = store.acceptTurn(member, {
      scope: decodeBrowserScope({ ...live.scope, timelineId: funded }),
      sessionId: "funded-session",
      messageId: "stopped",
      text: "Hello",
    });
    await entered.promise;
    const stopping = control("stop-funded-model", true);
    try {
      await expect
        .poll(() =>
          owner.sql(
            "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND mode='ExclusiveLock' AND NOT granted",
          ),
        )
        .toBe("1");
    } finally {
      release.resolve();
    }
    const accepted = await accepting;
    expect((await stopping).status).toBe(200);
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id IN ('funded-session:inbound:stopped','funded-session:message:stopped')",
      ),
    ).toBe("2");
    const toolAdmission = await admitSpend(
      async (op) => op(store),
      fetch,
      undefined,
      member,
      accepted.fiber!,
      "tool_call",
    );
    expect(toolAdmission).toEqual({ admitted: false, cause: "branch_stopped" });
    await expect(
      store.acceptTurn(member, {
        scope: decodeBrowserScope({ ...live.scope, timelineId: funded }),
        sessionId: "funded-session",
        messageId: "fresh-after-stop",
        text: "Hello",
      }),
    ).rejects.toMatchObject({ code: "branch_stopped" });
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE '%fresh-after-stop%'",
      ),
    ).toBe("0");
    expect(await talk(funded, ordinary.sessionId, ordinary.messageId)).toEqual(successful);
    const stopped = await talk(funded, "funded-session", "stopped");
    expect(stopped.serviceOutcome).toBe("usage_refused");
    expect(stopped.text).toContain("branch_stopped");
    expect(calls).toEqual(["funded-session"]);
    expect(
      await owner.sql(
        `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${funded}'`,
      ),
    ).toBe("1");
    expect((await control("resume-funded-model", false)).status).toBe(200);
    await owner.sql(`INSERT INTO clockgrove.usage_admission_hooks(tenant_id,world_id,timeline_id,space_id,principal_id,hook_id,url)
      VALUES('${live.scope.tenantId}','${live.scope.worldId}','${funded}','${live.scope.spaceId}','${member.principalId}','preview-hook','https://fixture.invalid/admission')`);
    let hooksSent = 0;
    expect(
      await admitSpend(
        async (op) => op(store),
        async () => {
          hooksSent++;
          return Response.json({ admit: true });
        },
        "fixture-only",
        member,
        accepted.fiber!,
        "tool_call",
      ),
    ).toEqual({ admitted: true });
    expect(hooksSent).toBe(0);
    const fallbackStopped = await talk(
      funded,
      "funded-session",
      "fallback-stopped",
      "Stop fallback",
    );
    expect(fallbackStopped.serviceOutcome).toBe("usage_refused");
    expect(fallbackStopped.text).toContain("branch_stopped");
    expect(
      await owner.sql(
        `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${funded}'`,
      ),
    ).toBe("2");
    expect((await control("resume-after-primary", false)).status).toBe(200);
    const first = await talk(funded, "funded-session", "first", "Fallback");
    expect(first.serviceOutcome).toBe("model_unavailable");
    expect(await talk(funded, "funded-session", "first", "Fallback")).toEqual(first);
    expect((await talk(funded, "funded-session", "second")).serviceOutcome).toBe(
      "model_unavailable",
    );
    expect(
      (await talk(live.scope.timelineId, live.sessionId, "live")).serviceOutcome,
    ).toBeUndefined();
    expect((await talk(live.scope.timelineId, live.sessionId, "live-again")).serviceOutcome).toBe(
      "usage_refused",
    );
    expect(
      await owner.sql(`SELECT calls FROM clockgrove.usage_tallies WHERE world_id='${live.scope.worldId}'
      AND scope='world' AND category='model_call' AND period='total'`),
    ).toBe("1");
    expect(calls).toEqual(["funded-session", "funded-session", "funded-session", live.sessionId]);

    await expect(
      store.acceptTurn(member, { ...ordinary, previewFixtureRunKey: fixtureKey }),
    ).rejects.toMatchObject({ code: "message_id_reused" });
    expect(await talk(funded, ordinary.sessionId, ordinary.messageId)).toEqual(successful);

    // A transcript alone cannot establish the origin of a turn.
    const orphan = { ...ordinary, messageId: "missing-fiber" };
    await owner.sql(`BEGIN;
      WITH saved AS (
        SELECT tenant_id,session_id,message_count FROM clockgrove.conversation_sessions WHERE session_id='funded-session'
      ), appended AS (
        INSERT INTO clockgrove.conversation_messages
          (tenant_id,session_id,principal_id,sequence,message_id,role,author_id,voice_mode,content_artifact_id,grounding)
        SELECT m.tenant_id,m.session_id,m.principal_id,s.message_count+m.sequence,
          '${orphan.messageId}' || CASE m.role WHEN 'actor' THEN ':reply' ELSE '' END,
          m.role,m.author_id,m.voice_mode,m.content_artifact_id,m.grounding
        FROM clockgrove.conversation_messages m JOIN saved s USING (tenant_id,session_id)
        WHERE m.message_id IN ('${ordinary.messageId}','${ordinary.messageId}:reply') RETURNING sequence
      )
      INSERT INTO clockgrove.conversation_turns
        (tenant_id,session_id,principal_id,turn,input_sequence,output_sequence,model,state)
      SELECT t.tenant_id,t.session_id,t.principal_id, s.message_count/2+1,
        (SELECT min(sequence) FROM appended),(SELECT max(sequence) FROM appended),t.model,t.state
        FROM clockgrove.conversation_turns t JOIN saved s USING (tenant_id,session_id) WHERE t.turn=1;
      UPDATE clockgrove.conversation_sessions SET message_count=message_count+2 WHERE session_id='funded-session';
      COMMIT;`);
    await expect(store.acceptTurn(member, orphan)).rejects.toThrow(
      "conversation receipt has no turn fiber",
    );
  } finally {
    await client.close();
  }
  expect(
    await owner.sql(
      `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${funded}'`,
    ),
  ).toBe("3");
  expect(
    await owner.sql(
      `SELECT sum(model_calls_admitted) FROM clockgrove.timelines WHERE timeline_id IN ('${empty}','${live.scope.timelineId}')`,
    ),
  ).toBe("0");
}
