// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Durable authoring store serializes revision-fenced exact retries and refuses illegal
//   transitions under native PostgreSQL authority.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlAuthoringWorkflowStore } from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import { authorization, type JournalDatabase, openJournalDatabase } from "./journal-request.js";

let db: JournalDatabase;
beforeAll(async () => {
  db = await openJournalDatabase(2);
}, 60_000);
afterAll(() => db?.close());

it("persists exact workflow steps across store reconstruction and fences concurrent revisions", async () => {
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const human = authorization("a", ["public_scene"]) as never;
  const key = {
    tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
    applicationRunId: decodeOpaqueId("authoring-one", "RunId"),
  };
  const input = {
    ...key,
    worldId: decodeOpaqueId("world-j-a", "WorldId"),
    timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
    request: { source: "hand-authored", hash: "pond" },
  };
  const store = new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  expect((await store.register(auth, input, 10n)).state).toBe("requested");
  expect(await store.register(auth, input, 99n)).toEqual(await store.register(auth, input, 10n));
  await expect(
    store.register(auth, { ...input, request: { hash: "changed" } }, 10n),
  ).rejects.toThrow("identity conflict");
  await expect(
    store.transition(human, key, "forbidden", 0n, { type: "start", source: "hand-authored" }, 11n),
  ).rejects.toThrow();
  const compiling = await store.transition(
    auth,
    key,
    "start",
    0n,
    { type: "start", source: "hand-authored" },
    11n,
  );
  expect(compiling).toMatchObject({ state: "compiling", revision: 1n, enteredAt: 11n });
  const recovered = new PostgreSqlAuthoringWorkflowStore(db.clients[1]!);
  const encodedInput = {
    ...input,
    applicationRunId: decodeOpaqueId("authoring-bigint-request", "RunId"),
    request: { source: "hand-authored", changeset: { base: { heads: [{ revision: 42n }] } } },
  };
  await store.register(auth, encodedInput, 10n);
  expect((await recovered.read(auth, encodedInput)).request).toEqual({
    source: "hand-authored",
    changeset: { base: { heads: [{ revision: 42n }] } },
  });
  expect((await recovered.register(auth, encodedInput, 99n)).revision).toBe(0n);
  await expect(
    recovered.register(
      auth,
      {
        ...encodedInput,
        request: { source: "hand-authored", changeset: { base: { heads: [{ revision: "42" }] } } },
      },
      99n,
    ),
  ).rejects.toThrow("identity conflict");
  await db.truth(`INSERT INTO clockgrove.authoring_workflows
    (tenant_id,world_id,timeline_id,run_id,request,snapshot)
    SELECT tenant_id,world_id,timeline_id,'authoring-raw-request',
      '{"source":"hand-authored","hash":"pond"}',
      jsonb_set(snapshot,'{applicationRunId}','"authoring-raw-request"')
    FROM clockgrove.authoring_workflows WHERE run_id='authoring-bigint-request'`);
  const rawKey = { ...key, applicationRunId: decodeOpaqueId("authoring-raw-request", "RunId") };
  expect((await recovered.read(auth, rawKey)).request).toEqual({
    source: "hand-authored",
    hash: "pond",
  });
  expect((await recovered.register(auth, { ...input, ...rawKey }, 99n)).revision).toBe(0n);
  expect((await recovered.read(auth, key)).snapshot).toEqual(compiling);
  expect(await recovered.stepIdForEvent(auth, key, "start")).toBe("start");
  expect(await recovered.stepIdForEvent(auth, key, "preview_created")).toBeUndefined();
  await expect(recovered.recoverFork(human, key, "start")).rejects.toThrow();
  await expect(recovered.reconcilePromotion(human, key, "start")).rejects.toThrow();
  await expect(recovered.reconcilePromotion(auth, key, "start")).rejects.toThrow();
  await expect(recovered.archiveBranch(human, key, input.timelineId)).rejects.toThrow();
  expect(
    await recovered.stepIdForEvent(authorization("b", ["public_scene"]) as never, key, "start"),
  ).toBeUndefined();
  expect(
    await recovered.transition(
      auth,
      key,
      "start",
      0n,
      { type: "start", source: "hand-authored" },
      999n,
    ),
  ).toEqual(compiling);
  await expect(
    recovered.transition(auth, key, "start", 0n, { type: "start", source: "compiler" }, 11n),
  ).rejects.toThrow("identity conflict");
  await expect(
    store.transition(
      auth,
      key,
      "stale",
      0n,
      { type: "compiled", changesetHash: "pond", needsAnswers: true },
      12n,
    ),
  ).rejects.toThrow("revision conflict");
  await expect(
    store.transition(auth, key, "illegal", 1n, { type: "validated" }, 12n),
  ).rejects.toThrow("illegal_transition");
  const wait = await store.transition(
    auth,
    key,
    "compile",
    1n,
    { type: "compiled", changesetHash: "pond", needsAnswers: true },
    12n,
  );
  expect(wait.waitExpiresAt).toBe(604800012n);
  const decisionId = decodeOpaqueId("authoring-answer", "AuthorityDecisionId");
  const event = { type: "answers", changesetHash: "answered", decisionId } as const;
  const decision = {
    version: 1,
    authorityDecisionId: decisionId,
    tenantId: key.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    commandId: "authoring-answer-command",
    actionId: "authoring:authoring-one:answer",
    outcome: "allow",
    attribution: {
      effectiveActorId: "author",
      causalRootActionId: "authoring:authoring-one:answer",
    },
    inputs: { principalId: "principal-j-a", grants: ["runtime:world-author"] },
  } as never;
  await expect(store.submitEvent(human, key, "answer", event, decision, 13n)).rejects.toThrow();
  expect(
    await db.truth(
      "SELECT count(*) FROM clockgrove.authority_decisions WHERE authority_decision_id='authoring-answer'",
    ),
  ).toBe("0");
  await db.truth(`INSERT INTO clockgrove.world_memberships
    (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    VALUES('tenant-j-a','world-j-a','timeline-j-a','space-j-a','principal-j-a','author-member','author-persona','{}',ARRAY['runtime:world-author'],'{"version":1,"allowedCategories":["public_scene"]}',now())`);
  const payload = {
    answers: [{ questionId: "pond-depth", choice: "apply_proposed", depth: 0.5 }],
    note: "pond",
  };
  await store.submitEvent(human, key, "answer", event, decision, 13n, payload);
  await recovered.submitEvent(human, key, "answer", event, decision, 13n, {
    note: "pond",
    answers: [{ depth: 0.5, choice: "apply_proposed", questionId: "pond-depth" }],
  });
  expect(await recovered.eventPayload(auth, key, decisionId)).toEqual({
    answers: [{ questionId: "pond-depth", choice: "apply_proposed", depth: 0.5 }],
    note: "pond",
  });
  await expect(
    recovered.submitEvent(human, key, "answer", event, decision, 13n, {
      ...payload,
      note: "changed",
    }),
  ).rejects.toThrow("identity conflict");
  for (const depth of [0.75, "0.5"]) {
    await expect(
      recovered.submitEvent(human, key, "answer", event, decision, 13n, {
        ...payload,
        answers: [{ questionId: "pond-depth", choice: "apply_proposed", depth }],
      }),
    ).rejects.toThrow("identity conflict");
  }
  await expect(
    recovered.submitEvent(human, key, "answer", event, decision, 13n, { note: undefined } as never),
  ).rejects.toThrow("JSON values");
  await expect(
    recovered.eventPayload(authorization("b", ["public_scene"]) as never, key, decisionId),
  ).resolves.toBeUndefined();

  expect((await recovered.read(human, key)).snapshot).toEqual(wait);
  expect(await store.pendingEvents(auth, key)).toEqual([event]);
  expect(await db.truth("SELECT count(*) FROM clockgrove.authoring_workflow_events")).toBe("1");
  const ended = await recovered.transition(auth, key, "expiry", 2n, { type: "expire" }, 604800012n);
  expect(await recovered.eventPayload(auth, key, decisionId)).toEqual(payload);
  expect(ended).toMatchObject({
    state: "expired",
    revision: 3n,
    evidence: { changesetHash: "pond" },
  });
  expect(await db.truth("SELECT count(*) FROM clockgrove.authoring_workflow_transitions")).toBe(
    "3",
  );
  expect(
    await db.truth(
      "SELECT terminal::text FROM clockgrove.authoring_workflows WHERE run_id='authoring-one'",
    ),
  ).toBe("true");
}, 30_000);

it("resumes the runtime hand-authored prelude and expires its clarification wait", async () => {
  const { AuthoringWorkflow } = await import("../src/workflows.js");
  const resumeAuthoringPrelude = new AuthoringWorkflow().resume;
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const key = {
    tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
    applicationRunId: decodeOpaqueId("authoring-runtime-prelude", "RunId"),
  };
  const store = () => new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  await store().register(
    auth,
    {
      ...key,
      worldId: decodeOpaqueId("world-j-a", "WorldId"),
      timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
      request: { source: "hand-authored", changesetHash: "pond-exact-hash", needsAnswers: true },
    },
    100n,
  );
  expect((await resumeAuthoringPrelude(store(), auth, key, 101n)).state).toBe("compiling");
  const waiting = await resumeAuthoringPrelude(store(), auth, key, 102n);
  expect(waiting).toMatchObject({
    state: "clarification_wait",
    revision: 2n,
    waitExpiresAt: 604800102n,
    evidence: { changesetHash: "pond-exact-hash" },
  });
  expect(await resumeAuthoringPrelude(store(), auth, key, 103n)).toEqual(waiting);
  expect(await resumeAuthoringPrelude(store(), auth, key, 604800102n)).toMatchObject({
    state: "expired",
    revision: 3n,
    evidence: { changesetHash: "pond-exact-hash" },
  });
  expect((await resumeAuthoringPrelude(store(), auth, key, 604800103n)).revision).toBe(3n);
}, 30_000);

it("durably refuses malformed input and consumes authorized prelude cancellation", async () => {
  const { AuthoringWorkflow } = await import("../src/workflows.js");
  const runtime = new AuthoringWorkflow();
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const human = authorization("a", ["public_scene"]) as never;
  const store = new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  for (const [index, request] of [
    null,
    { source: "compiler" },
    { source: "hand-authored", changesetHash: "", needsAnswers: false },
  ].entries()) {
    const key = {
      tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
      applicationRunId: decodeOpaqueId(`invalid-prelude-${index}`, "RunId"),
    };
    await store.register(
      auth,
      {
        ...key,
        worldId: decodeOpaqueId("world-j-a", "WorldId"),
        timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
        request,
      },
      1n,
    );
    const failed = await runtime.resume(store, auth, key, 2n);
    expect(failed).toMatchObject({
      state: "failed",
      revision: 1n,
      evidence: { reasonCode: "invalid-hand-authored-request" },
    });
    expect(await runtime.resume(store, auth, key, 3n)).toEqual(failed);
  }
  for (const [index, state] of ["requested", "compiling", "clarification_wait"].entries()) {
    const run = `cancel-prelude-${index}`;
    const key = {
      tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
      applicationRunId: decodeOpaqueId(run, "RunId"),
    };
    await store.register(
      auth,
      {
        ...key,
        worldId: decodeOpaqueId("world-j-a", "WorldId"),
        timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
        request: { source: "hand-authored", changesetHash: "pond", needsAnswers: true },
      },
      1n,
    );
    for (let step = 0; step < index; step++)
      await runtime.resume(store, auth, key, BigInt(step + 2));
    expect((await store.read(auth, key)).snapshot.state).toBe(state);
    const decisionId = decodeOpaqueId(`cancel-decision-${index}`, "AuthorityDecisionId");
    const event = { type: "cancel", decisionId } as const;
    const decision = {
      version: 1,
      authorityDecisionId: decisionId,
      tenantId: key.tenantId,
      worldId: "world-j-a",
      timelineId: "timeline-j-a",
      commandId: `cancel-command-${index}`,
      actionId: `authoring:${run}:cancel`,
      outcome: "allow",
      attribution: { effectiveActorId: "author", causalRootActionId: `authoring:${run}:cancel` },
      inputs: { principalId: "principal-j-a", grants: ["runtime:world-author"] },
    } as never;
    await store.submitEvent(human, key, "cancel", event, decision, 10n);
    expect(await runtime.resume(store, auth, key, 11n)).toMatchObject({
      state: "cancelled",
      revision: BigInt(index + 1),
    });
    expect(await store.pendingEvents(auth, key)).toEqual([]);
    expect((await runtime.resume(store, auth, key, 12n)).state).toBe("cancelled");
  }
}, 30_000);

it("serializes runtime steps with cancellation admission and rolls back an interrupted step", async () => {
  await db.truth(`INSERT INTO clockgrove.world_memberships
    (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    VALUES('tenant-j-a','world-j-a','timeline-j-a','space-j-a','principal-j-a','author-member','author-persona','{}',ARRAY['runtime:world-author'],'{"version":1,"allowedCategories":["public_scene"]}',now()) ON CONFLICT DO NOTHING`);
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const human = authorization("a", ["public_scene"]) as never;
  const key = {
    tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
    applicationRunId: decodeOpaqueId("serialized-authoring", "RunId"),
  };
  const store = new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  const other = new PostgreSqlAuthoringWorkflowStore(db.clients[1]!);
  await store.register(
    auth,
    {
      ...key,
      worldId: decodeOpaqueId("world-j-a", "WorldId"),
      timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
      request: { source: "hand-authored", changesetHash: "pond", needsAnswers: false },
    },
    1n,
  );
  const advance = (scoped: PostgreSqlAuthoringWorkflowStore) =>
    scoped.transition(
      auth,
      key,
      "serialized-start",
      0n,
      { type: "start", source: "hand-authored" },
      2n,
    );
  await expect(
    store.withWorkflowLock(auth, key, async (scoped) => {
      await advance(scoped);
      throw new Error("interrupted before commit");
    }),
  ).rejects.toThrow("interrupted before commit");
  expect((await other.read(auth, key)).snapshot).toMatchObject({
    state: "requested",
    revision: 0n,
  });
  expect(
    await db.truth(
      "SELECT count(*) FROM clockgrove.authoring_workflow_transitions WHERE run_id='serialized-authoring'",
    ),
  ).toBe("0");
  await expect(
    store.withWorkflowLock(human, key, async () => {
      throw new Error("human callback must never run");
    }),
  ).rejects.toThrow("authoring workflow not found");
  let entered!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const executing = store.withWorkflowLock(auth, key, async (scoped, record) => {
    expect(record.snapshot.state).toBe("requested");
    const next = await advance(scoped);
    entered();
    await released;
    return next;
  });
  await Promise.race([held, executing]);
  const pid = (await db.clients[1]!.query("SELECT pg_backend_pid() AS pid")).rows[0] as {
    pid: number;
  };
  const decisionId = decodeOpaqueId("serialized-cancel-decision", "AuthorityDecisionId");
  const event = { type: "cancel", decisionId } as const;
  const decision = {
    version: 1,
    authorityDecisionId: decisionId,
    tenantId: key.tenantId,
    worldId: "world-j-a",
    timelineId: "timeline-j-a",
    commandId: "serialized-cancel-command",
    actionId: "authoring:serialized-authoring:cancel",
    outcome: "allow",
    attribution: {
      effectiveActorId: "author",
      causalRootActionId: "authoring:serialized-authoring:cancel",
    },
    inputs: { principalId: "principal-j-a", grants: ["runtime:world-author"] },
  } as never;
  const admission = other.submitEvent(human, key, "cancel", event, decision, 3n);
  try {
    await expect
      .poll(() =>
        db.truth(
          "SELECT count(*) FROM pg_stat_activity WHERE pid=" +
            pid.pid +
            " AND wait_event_type='Lock'",
        ),
      )
      .toBe("1");
    expect(
      await db.truth(
        "SELECT count(*) FROM clockgrove.authoring_workflow_events WHERE run_id='serialized-authoring'",
      ),
    ).toBe("0");
  } finally {
    release();
    await executing;
    await admission;
  }
  expect(await other.pendingEvents(auth, key)).toEqual([event]);
  const cancelled = await other.withWorkflowLock(auth, key, async (scoped, record) =>
    scoped.transition(auth, key, "serialized-cancel", record.snapshot.revision, event, 4n),
  );
  expect(cancelled).toMatchObject({ state: "cancelled", revision: 2n });
  expect(
    await db.truth(
      "SELECT snapshot->>'state' FROM clockgrove.authoring_workflows WHERE run_id='serialized-authoring'",
    ),
  ).toBe("cancelled");
}, 30_000);

it("retains the durable revision when the native effect owner is unavailable", async () => {
  const { AuthoringWorkflow } = await import("../src/workflows.js");
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const key = {
    tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
    applicationRunId: decodeOpaqueId("coordinator-no-effects", "RunId"),
  };
  const store = new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  await store.register(
    auth,
    {
      ...key,
      worldId: decodeOpaqueId("world-j-a", "WorldId"),
      timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
      request: { source: "hand-authored", changesetHash: "pond", needsAnswers: false },
    },
    1n,
  );
  const runtime = new AuthoringWorkflow();
  await runtime.resume(store, auth, key, 2n);
  const validating = await runtime.resume(store, auth, key, 3n);
  expect(validating).toMatchObject({ state: "validating", revision: 2n });
  await expect(runtime.resume(store, auth, key, 4n)).rejects.toThrow(
    "native effect owner required",
  );
  const restarted = new PostgreSqlAuthoringWorkflowStore(db.clients[1]!);
  expect((await restarted.read(auth, key)).snapshot).toEqual(validating);
  expect(
    await db.truth(
      "SELECT count(*) FROM clockgrove.authoring_workflow_transitions WHERE run_id='coordinator-no-effects'",
    ),
  ).toBe("2");
}, 30_000);

it("samples a runtime step clock after the workflow lock while refusing stale explicit times", async () => {
  const { resumeAuthoringWorkflow } = await import("../src/authoring-workflow.js");
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const key = {
    tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
    applicationRunId: decodeOpaqueId("serialized-clock", "RunId"),
  };
  const store = new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  const other = new PostgreSqlAuthoringWorkflowStore(db.clients[1]!);
  await store.register(
    auth,
    {
      ...key,
      worldId: decodeOpaqueId("world-j-a", "WorldId"),
      timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
      request: { source: "hand-authored", changesetHash: "pond", needsAnswers: false },
    },
    1n,
  );
  let entered!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const executing = store.withWorkflowLock(auth, key, async (scoped) => {
    await scoped.transition(
      auth,
      key,
      "clock-start",
      0n,
      { type: "start", source: "hand-authored" },
      100n,
    );
    entered();
    await released;
  });
  await Promise.race([held, executing]);
  const pid = (await db.clients[1]!.query("SELECT pg_backend_pid() AS pid")).rows[0] as {
    pid: number;
  };
  let wall = 50n;
  let samples = 0;
  const pending = resumeAuthoringWorkflow(other, auth, key, () => {
    samples++;
    return wall;
  });
  try {
    await expect
      .poll(() =>
        db.truth(
          "SELECT count(*) FROM pg_stat_activity WHERE pid=" +
            pid.pid +
            " AND wait_event_type='Lock'",
        ),
      )
      .toBe("1");
    expect(samples).toBe(0);
    wall = 101n;
  } finally {
    release();
    await executing;
  }
  expect(await pending).toMatchObject({ state: "validating", revision: 2n, enteredAt: 101n });
  expect(samples).toBe(1);
  await expect(
    resumeAuthoringWorkflow(other, auth, key, 50n, {
      validate: async () => ({ type: "validated" }),
    } as never),
  ).rejects.toThrow("clock_regressed");
});
