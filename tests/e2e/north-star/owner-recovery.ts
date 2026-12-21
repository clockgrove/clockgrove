import { deepStrictEqual } from "node:assert/strict";
import { expect } from "vitest";
import { advanceCommand } from "../../../apps/runtime/test/world-fixture.js";
import {
  currentNativeTestIdentity,
  type NativeWorldOwner,
} from "../../../apps/runtime/test/world-owner/native-harness.js";
import { NativeDriver } from "../../../apps/runtime/test/world-owner/native-parity.js";
import {
  type CanonicalNode,
  decodeCanonicalNode,
  worldStateHash,
} from "../../../packages/application/src/index.js";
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
  decodeWorldStatus,
  type SceneConnectionAttachment,
} from "../../../packages/contracts/src/index.js";
import type { WorldState } from "../../../packages/domain/src/index.js";

import { durableNorthStarFaults } from "./durable-faults.js";
import { recordFaultResults } from "./record.js";

export const recoveredNorthStarFaults = [
  "owner restart",
  "model stream failure",
  "socket hibernation",
  "Workflow retry/deploy",
  "PostgreSQL/Hyperdrive interruption",
  "socket delivery-ledger loss",
  "Queue duplicate/DLQ",
  "browser context loss",
];

export async function waitForNorthStar(probe: () => Promise<boolean>, deadline: number) {
  const until = Math.min(deadline, Date.now() + 30000);
  while (Date.now() < until) {
    if (await probe()) return;
    const remaining = until - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
  }
  throw new Error("north-star shared recovery deadline expired");
}

export function northStarObservers(
  owner: NativeWorldOwner,
  credential: (index: number) => string | undefined = () => undefined,
) {
  const scope = decodeBrowserScope(owner.scope);
  const projections: (SceneProjection | undefined)[] = [];
  const statuses: string[] = [];
  const connections = [0, 0];
  const histories: string[][] = [[], []];
  const make = (index: number) =>
    new SceneProjectionClient(
      scope,
      async (signal) => {
        connections[index]! += 1;
        return sceneSocket(scope, () => owner.token(credential(index)), await owner.origin(), {
          signal,
        });
      },
      (status, _scene, projection) => {
        statuses[index] = status;
        histories[index]!.push(status);
        if (status === "ready") projections[index] = projection;
      },
    );
  const clients = [0, 1].map(make);
  const close = () => {
    for (const client of clients) client.disconnect();
  };
  const ready = async (deadline = Date.now() + 30000, state?: WorldState) => {
    if (!state) {
      const document = await owner.sql(
        `SELECT document::text FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
      );
      state = (decodeCanonicalNode(JSON.parse(document)) as { state: WorldState }).state;
    }
    const revision = state.revision;
    await waitForNorthStar(
      async () =>
        statuses.every((status) => status === "ready") &&
        projections[0]?.revision === revision &&
        projections[1]?.revision === revision,
      deadline,
    );
    for (const projection of projections) {
      expect(projection).toMatchObject({
        simulationTime: state.simulationTime,
        weather: state.weather,
      });
      const expected = state.entities
        .filter((entity) => entity.spaceId === scope.spaceId)
        .map(({ objectId, pose }) => [
          objectId,
          { ...pose, coordinates: pose.coordinates.map(String) },
        ]);
      expect(projection!.entities.map(({ objectId, pose }) => [objectId, pose]).sort()).toEqual(
        expected.sort(),
      );
    }
  };
  return { clients, connections, close, ready, projections, statuses, histories, make };
}

export async function northStarOwnerRecovery(
  owner: NativeWorldOwner,
  sessionId: string,
  commandId: string,
  workflowRetry: { requestId: string; failures: number; retries: number; status: string },
) {
  // All convergence waits share one testing.md 30-second window within the 60-second journey.
  const deadline = Date.now() + 30000;
  const scope = decodeBrowserScope(owner.scope);
  const ok = <T extends { status: number; body: unknown }>(response: T) => {
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body;
  };
  const body = async (path: string, fields: object = {}) =>
    ok(await owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields }));
  const settle = () => new NativeDriver(owner, Promise.resolve(), true).settle();
  const { clients, connections, close, ready, projections, statuses } = northStarObservers(
    owner,
    (index) => (index === 0 ? undefined : "outsider-session-token"),
  );
  const converge = async () => {
    await ready(deadline);
    expect(statuses).toEqual(["ready", "ready"]);
    const [full, narrow] = projections as [SceneProjection, SceneProjection];
    const physical = (scene: SceneProjection) => {
      const { audienceHash, privateCognition, interactions, ...world } = scene;
      return world;
    };
    expect(physical(narrow)).toEqual(physical(full));
    expect(narrow.audienceHash).not.toBe(full.audienceHash);
    const identity = { actorId: "fixture.keeper", targetObjectId: "fixture.snack-dish" };
    expect(full.privateCognition?.filter(({ actorId }) => actorId === "fixture.keeper")).toEqual(
      [
        ["scripted:keeper-snack-belief", "belief", 3000],
        ...[1, 2, 3].map((index) => [`scripted:keeper-snack-memory-${index}`, "memory", 1500]),
      ].map(([ref, kind, value]) => ({ ...identity, ref, kind, value })),
    );
    expect(narrow.privateCognition).toBeUndefined();
    const keeper = full.interactions.find(({ entityId }) => entityId === "fixture.keeper")!;
    expect(keeper.actions).toContainEqual({ kind: "talk", availability: "enabled" });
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
    const why = decodeRecordedWhy(await body("why", { commandId }));
    expect(why).toMatchObject({
      ...owner.scope,
      commandId,
      receiptStatus: "committed",
      entry: { kind: "command" },
      traces: { status: "available" },
    });
    expect(why.traces.drafts.some((draft) => draft.objectId === "fixture.keeper")).toBe(true);
    return why.traces;
  };
  const transcript = () => body("conversations/read", { sessionId });
  type Snapshot = Record<"messages" | "participants" | "memberships", unknown> & {
    session: { actor_id: string; state: string };
    modelAttempts: string;
    receipts: {
      command_id: string;
      canonical_event_ids: string[];
      status: string;
      result: unknown;
    }[];
    memories: (Record<string, unknown> & { event_id: string })[];
    events: (Record<string, unknown> & { event_id: string })[];
    effects: (Record<string, unknown> & { effect_id: string })[] | null;
    attempts: (Record<string, unknown> & { effect_id: string })[] | null;
    states: {
      simulation_time: number;
      revision: number;
      state_hash: string;
      document: CanonicalNode;
    }[];
  };
  const json = async (query: string) => JSON.parse(await owner.sql(query));
  const messageQuery = `SELECT json_agg(m ORDER BY sequence) FROM clockgrove.conversation_messages m WHERE session_id='${sessionId}'`;
  const snapshot = () =>
    json(`SELECT json_build_object(
      'states',(SELECT json_agg(s ORDER BY partition_id) FROM clockgrove.partition_states s WHERE timeline_id='${owner.scope.timelineId}'),
      'events',(SELECT json_agg(e ORDER BY journal_position) FROM clockgrove.events e WHERE timeline_id='${owner.scope.timelineId}'),
      'receipts',(SELECT json_agg(r ORDER BY command_id) FROM clockgrove.command_receipts r WHERE target_address->>'timelineId'='${owner.scope.timelineId}'),
      'modelAttempts',(SELECT count(*)::text FROM clockgrove.run_steps WHERE kind='model_attempt'),
      'memberships',(SELECT json_agg(m ORDER BY membership_id) FROM clockgrove.world_memberships m), 'memories',(SELECT json_agg(c ORDER BY event_id) FROM clockgrove.cognitive_events c WHERE timeline_id='${owner.scope.timelineId}'),
      'session',(SELECT row_to_json(s) FROM clockgrove.conversation_sessions s WHERE session_id='${sessionId}'), 'messages',(${messageQuery}), 'participants',(SELECT json_agg(p ORDER BY principal_id) FROM clockgrove.conversation_participants p WHERE session_id='${sessionId}'),
      'effects',(SELECT json_agg(e ORDER BY effect_id) FROM clockgrove.effect_intents e), 'attempts',(SELECT json_agg(a ORDER BY effect_id,attempt_id) FROM clockgrove.effect_attempts a)
    )::text`) as Promise<Snapshot>;
  const history = (before: Snapshot, after: Snapshot, commands: string[] = []) => {
    const prior = new Set(before.receipts.map((row) => row.command_id));
    const additions = after.receipts.filter((row) => !prior.has(row.command_id));
    expect(additions.map((row) => row.command_id).sort()).toEqual([...commands].sort());
    expect(additions.map((row) => row.status)).toEqual(commands.map(() => "committed"));
    deepStrictEqual(
      after.receipts.filter((row) => prior.has(row.command_id)),
      before.receipts,
    );
    const eventIds = additions.flatMap((row) => row.canonical_event_ids);
    const added = after.events.filter((row) => eventIds.includes(row.event_id));
    expect(added.map((row) => row.event_id).sort()).toEqual(eventIds.sort());
    deepStrictEqual(
      after.events.filter((row) => !eventIds.includes(row.event_id)),
      before.events,
    );
  };
  const sessionRows = (value: Snapshot) =>
    (["session", "messages", "participants", "memberships"] as const).map((key) => value[key]);
  const witness = () => Promise.all([snapshot(), transcript(), inspect(), researchCalls()]);
  type Witness = Awaited<ReturnType<typeof witness>>;
  const isolation = (value: Witness) => [value[0].effects, value[0].attempts, value[3]];
  const idle = (value: Witness) => [...isolation(value), value[0].modelAttempts];
  const researchCalls = async () => {
    const response = await fetch(`${process.env.NATIVE_RESEARCH_ORIGIN}/count`);
    expect(response.status).toBe(200);
    return response.text();
  };
  const agent = (fields: object) =>
    owner.request("/actor-agent", { scope: owner.scope, actorId: "fixture.keeper", ...fields });
  const modelRoutes = async (enabled: boolean) => {
    expect(ok(await agent({ op: "model-routes", enabled }))).toEqual({ enabled });
  };
  const preserved = async (before: Witness, commands: string[] = [], memoryIds: string[] = []) => {
    const [current, status] = await Promise.all([witness(), body("world-status")]);
    history(before[0], current[0], commands);
    deepStrictEqual(
      current[0].memories.filter((row) => !memoryIds.includes(row.event_id)),
      before[0].memories,
    );
    const addedMemories = current[0].memories.filter((row) => memoryIds.includes(row.event_id));
    expect(addedMemories.map((row) => row.event_id).sort()).toEqual([...memoryIds].sort());
    expect(sessionRows(current[0])).toEqual(sessionRows(before[0]));
    expect(current.slice(1, 3)).toEqual(before.slice(1, 3));
    expect(decodeWorldStatus(status)).toMatchObject({
      ...owner.scope,
      privacyClass: "public_scene",
      revision: String(current[0].states[0]!.revision),
      clock: { simulationTime: String(current[0].states[0]!.simulation_time) },
    });
    return current;
  };
  const completeAdvance = (current: Snapshot, id: string, target: bigint, before: Snapshot) => {
    const stored = current.states[0]!;
    const revision = before.states[0]!.revision + current.events.length - before.events.length;
    expect(stored.revision).toBe(revision);
    const state = (decodeCanonicalNode(stored.document) as { state: WorldState }).state;
    expect([state.revision, state.simulationTime, worldStateHash(state)]).toEqual([
      BigInt(revision),
      target,
      stored.state_hash,
    ]);
    expect(stored.simulation_time).toBe(Number(target));
    const receipt = current.receipts.find((row) => row.command_id === id)!;
    const events = current.events.filter((row) => row.command_id === id);
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((row) => row.event_id).sort()).toEqual(
      [...receipt.canonical_event_ids].sort(),
    );
    expect(receipt).toMatchObject({
      status: "committed",
      result: {
        value: {
          status: "committed",
          revision: String(revision),
          simulationTime: String(target),
          complete: true,
          eventCount: events.length,
          stateHash: stored.state_hash,
        },
      },
    });
  };
  const continuation = async (id: string, previous?: Witness) => {
    const before = previous ?? (await witness());
    const target = BigInt(before[0].states[0]!.simulation_time) + 1n;
    const command = advanceCommand(owner.world, id, target, null);
    ok(await owner.submit(command));
    await settle();
    const after = await preserved(before, [command.commandId]);
    completeAdvance(after[0], id, target, before[0]);
    expect(idle(after)).toEqual(idle(before));
    return { commandId: command.commandId, after };
  };
  const ceiling = await owner.sql(
    "SELECT privacy_ceiling::text FROM clockgrove.world_memberships WHERE principal_id='principal-outsider'",
  );
  try {
    await owner.sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-outsider'`,
    );
    await settle();
    await Promise.all(clients.map((client) => client.connect()));
    await converge();
    const [before, originalTranscript, traces, externalCalls] = await witness();
    expect(before.session).toMatchObject({ actor_id: "fixture.keeper", state: "active" });
    expect(before.memories.length).toBeGreaterThan(0);
    const beforeRestart = [...connections];
    await owner.replace(false);
    await settle();
    expect(await witness()).toEqual([before, originalTranscript, traces, externalCalls]);
    // Each client must reopen after restart; cached ready states cannot satisfy this check.
    await waitForNorthStar(
      async () => connections.every((count, index) => count > beforeRestart[index]!),
      deadline,
    );
    await converge();
    const receipt = decodeTalkReceipt(
      await body("talk", {
        sessionId,
        messageId: "north-star-owner-restart-session",
        text: "Continue our conversation after the restart.",
      }),
    );
    expect(receipt.session.sessionId).toBe(sessionId);
    const streamMessageId = "north-star-model-stream";
    const streamInput = {
      version: 1,
      ...owner.scope,
      sessionId,
      messageId: streamMessageId,
      text: "fixture:stream-failure",
    };
    const beforeStream = await snapshot();
    const beforeHistory = beforeStream.messages as Record<string, unknown>[];
    const history = () => json(messageQuery) as Promise<Record<string, unknown>[]>;
    const durable = ({ session, messages, modelAttempts, ...retained }: Snapshot) => retained;
    const preserved = async () => {
      const [current, currentTraces, currentCalls] = await Promise.all([
        snapshot(),
        inspect(),
        researchCalls(),
        converge(),
      ]);
      deepStrictEqual(durable(current), durable(beforeStream));
      expect(current.session).toMatchObject({ actor_id: "fixture.keeper", state: "active" });
      expect([currentTraces, currentCalls]).toEqual([traces, externalCalls]);
    };
    ok(await agent({ op: "fault", phase: "interrupt:model_running:streaming" }));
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
      expect([streamStatus, deltas, outcome]).toEqual([200, ["Model "], { kind: "interrupted" }]);
      expect(await agent({ op: "stream-failure" })).toEqual({
        status: 200,
        body: { chunks: 1, failed: true, finished: false },
      });
      const committedHistory = await history();
      expect(committedHistory).toEqual([
        ...beforeHistory,
        ...["caretaker", "actor"].map((role, index) =>
          expect.objectContaining({
            message_id: `${streamMessageId}${index === 0 ? "" : ":reply"}`,
            role,
            sequence: receipt.reply.sequence + index + 1,
          }),
        ),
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
      expect(await body("turns/status", { sessionId, messageId: streamMessageId })).toMatchObject({
        phase: "completed",
      });
      await preserved();
    } finally {
      expect((await agent({ op: "fault", phase: null })).status).toBe(200);
    }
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
      const sceneReads = async () =>
        (ok(await owner.request(`/scene/reads?${query}`, null)) as { reads: number }).reads;
      const connected = [...connections];
      const retained = await attachments();
      expect(retained.map(({ principalId }) => principalId)).toEqual([
        "principal-outsider",
        "principal-runtime",
      ]);
      const [beforeHibernation, beforeTranscript] = await Promise.all([snapshot(), transcript()]);
      expect(await sceneReads()).toBeGreaterThan(0);
      await owner.hibernateSpace();
      expect(await attachments()).toEqual(retained);
      expect(await sceneReads()).toBe(0);
      expect(await witness()).toEqual([beforeHibernation, beforeTranscript, traces, externalCalls]);
      expect(connections).toEqual(connected);
      expect(workflowRetry).toEqual({
        requestId: expect.stringMatching(/^ingestion:/u),
        failures: 1,
        retries: 1,
        status: "complete",
      });
      const [continued, continuedTranscript, continuedTraces, continuedCalls] = (
        await continuation("north-star-owner-restart-advance")
      ).after;
      expect([continued.effects, continued.attempts]).toEqual([before.effects, before.attempts]);
      expect(continuedTraces).toEqual(traces);
      await converge();
      // Hibernation kept each socket's perception cursor exactly (above). The advance then gives
      // every socket new source events to scan, so only that delivery position moves on.
      const sequence = (cursor: string | undefined) => BigInt(cursor?.split(".")[0] ?? -1);
      const advanced = await attachments();
      expect(advanced.map(({ perceptionCursor, ...attachment }) => attachment)).toEqual(
        retained.map(({ perceptionCursor, ...attachment }) => attachment),
      );
      for (const [index, { perceptionCursor }] of advanced.entries())
        expect(sequence(perceptionCursor)).toBeGreaterThan(
          sequence(retained[index]!.perceptionCursor),
        );
      expect(connections).toEqual(connected);
      expect([continuedTranscript, continuedCalls]).toEqual([beforeTranscript, externalCalls]);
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
  const durableClients = northStarObservers(owner);
  const taught = await witness();
  const durableCommands: string[] = [];
  const convergeDurable = async () => {
    await durableClients.ready();
    expect(durableClients.projections[1]).toEqual(durableClients.projections[0]);
  };
  const taughtPreserved = async (requested?: [string, bigint]) => {
    const current = await preserved(taught, durableCommands);
    expect(idle(current)).toEqual(idle(taught));
    if (requested) completeAdvance(current[0], ...requested, taught[0]);
    else
      durableCommands.push(
        (await continuation(`north-star-taught-recovery-${durableCommands.length}`, current))
          .commandId,
      );
    await convergeDurable();
  };
  await modelRoutes(false);
  try {
    await Promise.all(durableClients.clients.map((client) => client.connect()));
    await durableNorthStarFaults(owner, (probe) => waitForNorthStar(probe, Date.now() + 30000), {
      preserved: taughtPreserved,
      commands: durableCommands,
    });
    durableClients.clients[1]!.disconnect();
    durableClients.projections[1] = undefined;
    durableClients.clients[1] = durableClients.make(1);
    await durableClients.clients[1]!.connect();
    await convergeDurable();
    await taughtPreserved();
  } finally {
    durableClients.close();
    await modelRoutes(true);
  }
  const recorded = await recordFaultResults(
    "scripted",
    owner.scope,
    currentNativeTestIdentity(),
    recoveredNorthStarFaults,
  );
  expect(recorded.scope).toEqual(owner.scope);
  const injection = currentNativeTestIdentity();
  expect(recorded.failurePoints).toEqual([
    ...recoveredNorthStarFaults.map((id) => ({ id, status: "new", injection })),
    { id: "Worker/DO deploy", status: "hosted-pending" },
  ]);
  expect(recorded.clientScope).toEqual(["asset failure"]);
  return async (id: string, operation: () => Promise<void | string[]>, external = false) => {
    if (id === "tool uncertainty" || id === "memory/consolidation failure") await settle();
    // Other runs follow a settled continuation; the original session/decision remain unchanged.
    const [current, calls] = await Promise.all([snapshot(), researchCalls()]);
    const baseline: Witness = [current, taught[1], taught[2], calls];
    const commands = (await operation()) ?? [];
    await settle();
    const memoryIds =
      id === "memory/consolidation failure"
        ? ((await json(
            `SELECT coalesce(jsonb_agg(ids.value),'[]')::text FROM clockgrove.consolidation_jobs j CROSS JOIN LATERAL jsonb_array_elements_text(j.committed_event_ids || jsonb_build_array(j.consolidation_id)) ids(value) WHERE j.timeline_id='${owner.scope.timelineId}' AND j.actor_id='fixture.keeper' AND j.simulation_time=${baseline[0].states[0]!.simulation_time + 600001}`,
          )) as string[])
        : [];
    if (id === "memory/consolidation failure") expect(memoryIds.length).toBeGreaterThan(0);
    const recovered = await preserved(baseline, commands, memoryIds);
    expect(recovered[0].states).toEqual(baseline[0].states);
    if (!external) expect(isolation(recovered)).toEqual(isolation(baseline));
    else {
      expect(recovered[3]).toBe(String(Number(baseline[3]) + 1));
      const effectId = commands[0]!.replace("trusted:research:", "");
      for (const key of ["effects", "attempts"] as const) {
        const rows = recovered[0][key] ?? [];
        expect(rows.filter((row) => row.effect_id !== effectId)).toEqual(baseline[0][key] ?? []);
        expect(rows.filter((row) => row.effect_id === effectId)).toEqual([
          expect.objectContaining({ effect_id: effectId, disposition: "uncertain" }),
        ]);
      }
    }
    await modelRoutes(false);
    try {
      await continuation(`north-star-fault-${id.replaceAll(/[^a-z]/gu, "-")}`, recovered);
    } finally {
      await modelRoutes(true);
    }
  };
}
