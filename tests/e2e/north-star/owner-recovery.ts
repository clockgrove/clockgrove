import { expect } from "vitest";
import { advanceCommand } from "../../../apps/runtime/test/world-fixture.js";
import {
  currentNativeTestIdentity,
  type NativeWorldOwner,
} from "../../../apps/runtime/test/world-owner/native-harness.js";
import { NativeDriver } from "../../../apps/runtime/test/world-owner/native-parity.js";
import {
  decodeBrowserScope,
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
  WorldClient,
} from "../../../packages/client/src/index.js";
import {
  decodeRecordedWhy,
  decodeTalkReceipt,
  type SceneConnectionAttachment,
} from "../../../packages/contracts/src/index.js";

import { recordFaultResults } from "./record.js";

/** Borrow the taught world and its live SDK clients for restart and stream recovery. */
export async function northStarOwnerRecovery(
  owner: NativeWorldOwner,
  sessionId: string,
  commandId: string,
  workflowRetry: { requestId: string; failures: number; retries: number; status: string },
) {
  // All convergence waits share one testing.md 30-second window within the 60-second journey.
  const deadline = Date.now() + 30000;
  const scope = decodeBrowserScope(owner.scope);
  const projections: (SceneProjection | undefined)[] = [];
  const statuses: string[] = [];
  const connections = [0, 0];
  const clients = [0, 1].map(
    (index) =>
      new SceneProjectionClient(
        scope,
        async (signal) => {
          connections[index]! += 1;
          return sceneSocket(
            scope,
            () => owner.token(index === 0 ? undefined : "outsider-session-token"),
            await owner.origin(),
            { signal },
          );
        },
        (status, _scene, projection) => {
          statuses[index] = status;
          if (status === "ready") projections[index] = projection;
        },
      ),
  );
  const close = () => {
    for (const client of clients) client.disconnect();
  };
  const converge = async () => {
    const revision = BigInt(
      await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
    );
    while (
      !(
        statuses.every((status) => status === "ready") &&
        projections[0]?.revision === revision &&
        projections[1]?.revision === revision
      )
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("north-star owner recovery deadline expired");
      // Match the native SQL waiter's cadence without fixed settling sleeps.
      await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
    }
    expect(statuses).toEqual(["ready", "ready"]);
    const [full, narrow] = projections as [SceneProjection, SceneProjection];
    const physical = ({
      audienceHash,
      privateCognition,
      interactions,
      ...world
    }: SceneProjection) => world;
    expect(physical(narrow)).toEqual(physical(full));
    expect(narrow.audienceHash).not.toBe(full.audienceHash);
    expect(full.privateCognition?.filter(({ actorId }) => actorId === "fixture.keeper")).toEqual([
      {
        ref: "scripted:keeper-snack-belief",
        kind: "belief",
        actorId: "fixture.keeper",
        targetObjectId: "fixture.snack-dish",
        value: 3000,
      },
      ...[1, 2, 3].map((index) => ({
        ref: `scripted:keeper-snack-memory-${index}`,
        kind: "memory",
        actorId: "fixture.keeper",
        targetObjectId: "fixture.snack-dish",
        value: 1500,
      })),
    ]);
    expect(narrow.privateCognition).toBeUndefined();
    const keeper = (projection: SceneProjection) =>
      projection.interactions.find(({ entityId }) => entityId === "fixture.keeper")!;
    expect(keeper(full).actions).toContainEqual({ kind: "talk", availability: "enabled" });
    expect(narrow.interactions).toEqual(
      full.interactions.map((interaction) => ({
        ...interaction,
        actions: interaction.actions.map((action) =>
          action.kind === "talk"
            ? { kind: "talk", availability: "disabled", reason: "conversation_not_permitted" }
            : action,
        ),
      })),
    );
    const input = { version: 1, ...owner.scope };
    expect((await owner.request("/v1/runtime/conversations/list", input)).status).toBe(200);
    expect(
      await owner.request("/v1/runtime/conversations/list", input, "outsider-session-token"),
    ).toEqual({ status: 403, body: { error: "authorization_refused" } });
  };
  const inspect = async () => {
    const response = await owner.request("/v1/runtime/why", {
      version: 1,
      ...owner.scope,
      commandId,
    });
    expect(response.status).toBe(200);
    const why = decodeRecordedWhy(response.body);
    expect(why).toMatchObject({ commandId, receiptStatus: "committed" });
    return why.traces;
  };
  const transcript = async () => {
    const response = await owner.request("/v1/runtime/conversations/read", {
      version: 1,
      ...owner.scope,
      sessionId,
    });
    expect(response.status).toBe(200);
    return response.body;
  };
  const snapshot = () =>
    owner.withSqlClient(async (client) => {
      const result = await client.query(
        `SELECT jsonb_build_object(
      'states',(SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) FROM clockgrove.partition_states s WHERE timeline_id='${owner.scope.timelineId}'),
      'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY journal_position) FROM clockgrove.events e WHERE timeline_id='${owner.scope.timelineId}'),
      'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY command_id) FROM clockgrove.command_receipts r),
      'memberships',(SELECT jsonb_agg(to_jsonb(m) ORDER BY membership_id) FROM clockgrove.world_memberships m),
      'memories',(SELECT jsonb_agg(to_jsonb(c) ORDER BY event_id) FROM clockgrove.cognitive_events c WHERE timeline_id='${owner.scope.timelineId}'),
      'session',(SELECT to_jsonb(s) FROM clockgrove.conversation_sessions s WHERE session_id=$1),
      'messages',(SELECT jsonb_agg(to_jsonb(m) ORDER BY sequence) FROM clockgrove.conversation_messages m WHERE session_id=$1),
      'participants',(SELECT jsonb_agg(to_jsonb(p) ORDER BY principal_id) FROM clockgrove.conversation_participants p WHERE session_id=$1),
      'effects',(SELECT jsonb_agg(to_jsonb(e) ORDER BY effect_id) FROM clockgrove.effect_intents e),
      'attempts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY effect_id,attempt_id) FROM clockgrove.effect_attempts a)
    ) AS evidence`,
        [sessionId],
      );
      return (
        result.rows[0] as {
          evidence: {
            session: { actor_id: string; state: string };
            memories: unknown[];
            events: unknown[];
            messages: unknown;
            participants: unknown;
            states: unknown;
            effects: unknown;
            attempts: unknown;
          };
        }
      ).evidence;
    });
  const modelAttempts = () =>
    owner.sql("SELECT count(*)::text FROM clockgrove.run_steps WHERE kind='model_attempt'");
  const researchCalls = async () => {
    const response = await fetch(`${process.env.NATIVE_RESEARCH_ORIGIN}/count`);
    expect(response.status).toBe(200);
    return response.text();
  };
  const modelRoutes = async (enabled: boolean) => {
    const response = await owner.request("/actor-agent", {
      scope: owner.scope,
      actorId: "fixture.keeper",
      op: "model-routes",
      enabled,
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ enabled });
  };
  const ceiling = await owner.sql(
    "SELECT privacy_ceiling::text FROM clockgrove.world_memberships WHERE principal_id='principal-outsider'",
  );
  try {
    await owner.sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-outsider'`,
    );
    await new NativeDriver(owner, Promise.resolve(), true).settle();
    await Promise.all(clients.map((client) => client.connect()));
    await converge();
    const before = await snapshot();
    expect(before.session).toMatchObject({ actor_id: "fixture.keeper", state: "active" });
    expect(before.memories.length).toBeGreaterThan(0);
    const originalTranscript = await transcript();
    const traces = await inspect();
    const externalCalls = await researchCalls();
    await owner.replace(false);
    await new NativeDriver(owner, Promise.resolve(), true).settle();
    expect(await snapshot()).toEqual(before);
    expect(await researchCalls()).toBe(externalCalls);
    expect(await transcript()).toEqual(originalTranscript);
    expect(await inspect()).toEqual(traces);
    // Reconnect to the replacement's origin so cached ready states cannot satisfy the assertion.
    await Promise.all(clients.map((client) => client.connect()));
    await converge();
    const talked = await owner.request("/v1/runtime/talk", {
      version: 1,
      ...owner.scope,
      sessionId,
      messageId: "north-star-owner-restart-session",
      text: "Continue our conversation after the restart.",
    });
    expect(talked.status, JSON.stringify(talked.body)).toBe(200);
    const receipt = decodeTalkReceipt(talked.body);
    expect(receipt.session.sessionId).toBe(sessionId);
    const streamMessageId = "north-star-model-stream";
    const streamInput = {
      version: 1,
      ...owner.scope,
      sessionId,
      messageId: streamMessageId,
      text: "fixture:stream-failure",
    };
    const agent = (fields: object) =>
      owner.request("/actor-agent", { scope: owner.scope, actorId: "fixture.keeper", ...fields });
    const history = () =>
      owner.withSqlClient(async (client) => {
        const result = await client.query(
          "SELECT to_jsonb(m) AS message FROM clockgrove.conversation_messages m WHERE session_id=$1 ORDER BY sequence",
          [sessionId],
        );
        return result.rows.map((row) => (row as { message: Record<string, unknown> }).message);
      });
    const beforeHistory = await history();
    const beforeStream = await snapshot();
    const durable = ({ session, ...retained }: typeof beforeStream) => retained;
    const preserved = async () => {
      const current = await snapshot();
      expect(durable(current)).toEqual(durable(beforeStream));
      expect(current.session).toMatchObject({ actor_id: "fixture.keeper", state: "active" });
      expect(await inspect()).toEqual(traces);
      expect(await researchCalls()).toBe(externalCalls);
      await converge();
    };
    expect((await agent({ op: "fault", phase: "break:model_running:streaming" })).status).toBe(200);
    try {
      let streamStatus: number | undefined;
      const sdk = new WorldClient(await owner.origin(), {
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          streamStatus = response.status;
          return response;
        },
      });
      let release: Promise<unknown> | undefined;
      const deltas: string[] = [];
      const outcome = await sdk.streamTalk(
        { scope, credential: () => owner.token() },
        { sessionId, messageId: streamMessageId, text: streamInput.text },
        (delta) => {
          deltas.push(delta);
          release ??= agent({ op: "release" }).catch((error: Error) =>
            expect(error.message).toContain("injected turn fault at model_running:streaming"),
          );
        },
        () => undefined,
      );
      await release;
      expect(streamStatus).toBe(200);
      expect(deltas).toEqual(["Model "]);
      expect(outcome).toEqual({ kind: "interrupted" });
      expect(await agent({ op: "stream-failure" })).toEqual({
        status: 200,
        body: { chunks: 1, failed: true, finished: false },
      });
      const committedHistory = await history();
      expect(committedHistory).toEqual([
        ...beforeHistory,
        expect.objectContaining({
          message_id: streamMessageId,
          role: "caretaker",
          sequence: receipt.reply.sequence + 1,
        }),
        expect.objectContaining({
          message_id: `${streamMessageId}:reply`,
          role: "actor",
          sequence: receipt.reply.sequence + 2,
        }),
      ]);
      await preserved();
      const recovered = await owner.request("/v1/runtime/talk", streamInput);
      expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
      const recoveredReceipt = decodeTalkReceipt(recovered.body);
      expect(recoveredReceipt.session).toMatchObject({ sessionId, actorId: "fixture.keeper" });
      expect([recoveredReceipt.message.sequence, recoveredReceipt.reply.sequence]).toEqual([
        receipt.reply.sequence + 1,
        receipt.reply.sequence + 2,
      ]);
      expect(recoveredReceipt.reply.text).toBe("Model unavailable. I could not finish this turn.");
      expect(recoveredReceipt.reply.serviceOutcome).toBe("model_unavailable");
      const transcript = await sdk.readConversation(
        { scope, credential: () => owner.token() },
        sessionId,
        recoveredReceipt.message.sequence,
      );
      if ("refused" in transcript) throw new Error(transcript.refused);
      expect(
        transcript.messages.find((message) => message.messageId === `${streamMessageId}:reply`)
          ?.serviceOutcome,
      ).toBe("model_unavailable");
      expect(await history()).toEqual(committedHistory);
      expect(await owner.request("/v1/runtime/talk", streamInput)).toEqual(recovered);
      expect(await history()).toEqual(committedHistory);
      const status = await owner.request("/v1/runtime/turns/status", {
        version: 1,
        ...owner.scope,
        sessionId,
        messageId: streamMessageId,
      });
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ phase: "completed" });
      await preserved();
    } finally {
      expect((await agent({ op: "fault", phase: null })).status).toBe(200);
    }
    const attempts = await modelAttempts();
    const time = BigInt(
      await owner.sql("SELECT simulation_time::text FROM clockgrove.partition_states"),
    );
    const advance = advanceCommand(
      owner.world,
      "north-star-owner-restart-advance",
      time + 1n,
      null,
    );
    await modelRoutes(false);
    try {
      const query = new URLSearchParams(owner.scope);
      const attachments = async () => {
        const response = await owner.request(`/scene/attachments?${query}`, null);
        expect(response.status).toBe(200);
        return (
          response.body as (Omit<SceneConnectionAttachment, "acknowledgedRevision"> & {
            acknowledgedRevision: string | null;
          })[]
        )
          .map(
            ({ acknowledgedRevision, acknowledgedAudienceHash, stalledSince, ...retained }) =>
              retained,
          )
          .sort((left, right) => left.principalId.localeCompare(right.principalId));
      };
      const sceneReads = async () => {
        const response = await owner.request(`/scene/reads?${query}`, null);
        expect(response.status).toBe(200);
        return (response.body as { reads: number }).reads;
      };
      const connected = [...connections];
      const retained = await attachments();
      expect(retained.map(({ principalId }) => principalId)).toEqual([
        "principal-outsider",
        "principal-runtime",
      ]);
      const beforeHibernation = await snapshot();
      const beforeTranscript = await transcript();
      expect(await sceneReads()).toBeGreaterThan(0);
      await owner.hibernateSpace();
      expect(await attachments()).toEqual(retained);
      expect(await sceneReads()).toBe(0);
      expect(await snapshot()).toEqual(beforeHibernation);
      expect(await transcript()).toEqual(beforeTranscript);
      expect(await inspect()).toEqual(traces);
      expect(await researchCalls()).toBe(externalCalls);
      expect(connections).toEqual(connected);
      expect(workflowRetry).toEqual({
        requestId: expect.stringMatching(/^ingestion:/u),
        failures: 1,
        retries: 1,
        status: "complete",
      });
      expect((await owner.submit(advance)).status).toBe(200);
      await new NativeDriver(owner, Promise.resolve(), true).settle();
      expect(await owner.sql("SELECT simulation_time::text FROM clockgrove.partition_states")).toBe(
        String(time + 1n),
      );
      expect(
        await owner.sql(
          "SELECT status FROM clockgrove.command_receipts WHERE command_id='north-star-owner-restart-advance'",
        ),
      ).toBe("committed");
      expect(await modelAttempts()).toBe(attempts);
      const continued = await snapshot();
      expect(continued.effects).toEqual(before.effects);
      expect(continued.attempts).toEqual(before.attempts);
      expect(await inspect()).toEqual(traces);
      await converge();
      expect(await attachments()).toEqual(retained);
      expect(connections).toEqual(connected);
      expect(await transcript()).toEqual(beforeTranscript);
      expect(await researchCalls()).toBe(externalCalls);
    } finally {
      await modelRoutes(true);
    }
  } finally {
    close();
    await owner.withSqlClient((client) =>
      client.query(
        "UPDATE clockgrove.world_memberships SET privacy_ceiling=$1::jsonb WHERE principal_id='principal-outsider'",
        [ceiling],
      ),
    );
  }
  const recorded = await recordFaultResults(
    "scripted",
    owner.scope,
    {
      file: "apps/runtime/test/north-star-learning.journey.postgres.test.ts",
      test: "retains teaching testimony, revised skill and native consolidation from one captured storm",
    },
    ["owner restart", "model stream failure", "socket hibernation", "Workflow retry/deploy"],
  );
  expect(recorded.scope).toEqual(owner.scope);
  const injection = currentNativeTestIdentity();
  expect(recorded.failurePoints).toEqual([
    { id: "owner restart", status: "new", injection },
    { id: "model stream failure", status: "new", injection },
    { id: "socket hibernation", status: "new", injection },
    { id: "Workflow retry/deploy", status: "new", injection },
    { id: "Worker/DO deploy", status: "hosted-pending" },
  ]);
  expect(recorded.clientScope).toEqual(["asset failure"]);
  return async (id: string, operation: () => Promise<void>, external = false) => {
    await new NativeDriver(owner, Promise.resolve(), true).settle();
    const baseline = await snapshot();
    const traces = await inspect();
    const calls = await researchCalls();
    const preserved = async () => {
      const current = await snapshot();
      expect(current.events).toEqual(expect.arrayContaining(baseline.events));
      expect(current.memories).toEqual(expect.arrayContaining(baseline.memories));
      expect(current.session).toEqual(baseline.session);
      expect(current.messages).toEqual(baseline.messages);
      expect(current.participants).toEqual(baseline.participants);
      expect(await inspect()).toEqual(traces);
      expect(
        (await owner.request("/v1/runtime/world-status", { version: 1, ...owner.scope })).status,
      ).toBe(200);
      return current;
    };
    await operation();
    await new NativeDriver(owner, Promise.resolve(), true).settle();
    const recovered = await preserved();
    expect(recovered.states).toEqual(baseline.states);
    if (!external) {
      expect(recovered.effects).toEqual(baseline.effects);
      expect(recovered.attempts).toEqual(baseline.attempts);
      expect(await researchCalls()).toBe(calls);
    }
    const attempts = await modelAttempts();
    const externalCalls = await researchCalls();
    const time = BigInt(
      await owner.sql(
        `SELECT simulation_time FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
      ),
    );
    await modelRoutes(false);
    try {
      expect(
        (
          await owner.submit(
            advanceCommand(
              owner.world,
              `north-star-fault-${id.replaceAll(/[^a-z]/gu, "-")}`,
              time + 1n,
              null,
            ),
          )
        ).status,
      ).toBe(200);
      await new NativeDriver(owner, Promise.resolve(), true).settle();
      const continued = await preserved();
      expect(continued.effects).toEqual(recovered.effects);
      expect(continued.attempts).toEqual(recovered.attempts);
      expect(await modelAttempts()).toBe(attempts);
      expect(await researchCalls()).toBe(externalCalls);
    } finally {
      await modelRoutes(true);
    }
  };
}
