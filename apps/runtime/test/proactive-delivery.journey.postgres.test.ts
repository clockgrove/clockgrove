// test-tier: 1
// test-seconds: 9.3
// test-claim: Delivers a canonical proactive reply once with snapshotted intent, consent and
//   quiet-hour governance
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ActivationAddress,
  CAPABILITY_REGISTRY,
  type ConversationParticipant,
  decodeCanonicalNode,
} from "@clockgrove/application";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { PostgreSqlActivations, PostgreSqlGovernedDelivery } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/proactive-delivery.journey.postgres.test.ts";
it("delivers a canonical proactive reply once with snapshotted intent, consent and quiet-hour governance", async () => {
  if (!isNativeWorldOwnerChild()) {
    const root = await mkdtemp(path.join(tmpdir(), "promise-reminder-"));
    const pack = path.join(root, "reference");
    await cp(path.resolve("worlds/fixture/reference"), pack, { recursive: true });
    const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
    const policyPath = "policies/actor-commands.json";
    const policyFile = path.join(pack, "resources", policyPath);
    const policy = JSON.parse(await readFile(policyFile, "utf8"));
    const commands = ["social.promise", "social.promise-keep"];
    policy.commands.push(...commands);
    const bytes = JSON.stringify(policy);
    await writeFile(policyFile, bytes);
    manifest.policies.find((p: { path: string }) => p.path === policyPath).sha256 = createHash(
      "sha256",
    )
      .update(bytes)
      .digest("hex");
    manifest.capabilities
      .find((c: { id: string }) => c.id === "fixture.speak")
      .commands.push(...commands.map((type) => ({ type, version: 1 })));
    await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
    try {
      await runNativeWorldOwnerProcess(FILE, pack, {
        prepare: async (fixture) => {
          await truthOf(
            fixture,
          )(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-observe','runtime:world-inspect'],
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`);
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const actorId = "fixture.keeper";
    const post = async (path: string, fields: object) => {
      const r = await owner.request(path, {
        version: 1,
        ...(path.startsWith("/v1/runtime/conversations/") ? owner.scope : {}),
        ...fields,
      });
      expect(r.status).toBe(200);
      return r.body as Record<string, unknown>;
    };
    const activationPost = (op: string, fields: object) =>
      post(`/v1/runtime/activations/${op}`, { scope: owner.scope, actorId, ...fields });
    const agent = (fields: object) =>
      post("/actor-agent", { scope: owner.scope, actorId, ...fields });
    const session = decodeConversationSession(
      await post("/v1/runtime/conversations/create", {
        actorId,
        channel: "fake",
        threadId: "proactive-thread",
      }),
    );
    const participant: ConversationParticipant = {
      tenantId: session.scope.tenantId,
      ...session.participants[0]!,
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    };
    const address: ActivationAddress = {
      scope: decodeBrowserScope(owner.scope),
      actorId,
      participant,
    };
    const target = { scope: address.scope, actorId, sessionId: session.sessionId };
    const consent = (
      enabled: boolean,
      quietHours: { startMinute: number; endMinute: number } | null = null,
    ) =>
      owner.withSqlClient((c) =>
        new PostgreSqlGovernedDelivery(c).configureConsent(participant, target, {
          enabled,
          timezone: "UTC",
          quietHours,
          budgetLimit: 20,
        }),
      );
    const configure = (
      id: string,
      delivery: object = { urgency: "normal", quietHoursBehavior: "delay" },
    ) =>
      activationPost("configure", {
        configuration: {
          id,
          sessionId: session.sessionId,
          kind: "operator",
          nextWakeAt: null,
          intervalMs: null,
          input: "Please send a private note",
          priority: 1,
          enabled: true,
          compiledRoutine: "escalate",
          delivery,
        },
        policy: { allowModel: true, modelBudget: 10 },
      });
    const wake = (configurationId: string, causalRoot: string) =>
      activationPost("wake", {
        wake: {
          configurationId,
          causalRoot,
          reason: { kind: "operator", commandId: causalRoot },
          evidence: "fixture event",
        },
      });
    expect(
      CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe", "runtime:world-command"]).available(),
    ).not.toContain("delivery.request");
    expect(
      await owner.sql(
        `SELECT clockgrove.lock_activation_delivery_authority('${owner.scope.tenantId}','${owner.scope.worldId}','${owner.scope.timelineId}','${owner.scope.spaceId}','${participant.principalId}')`,
      ),
    ).toBe("f");
    await consent(true);
    await configure("note");
    await configure("alias", { urgency: "urgent", quietHoursBehavior: "reject" });
    await agent({ op: "fault", phase: "hold:context_ready" });
    const first = wake("note", "note-root");
    await expect
      .poll(() =>
        owner.sql(
          "SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE phase='context_ready'",
        ),
      )
      .toBe("1");
    const joined = wake("alias", "alias-root");
    await expect
      .poll(() =>
        owner.sql("SELECT count(*) FROM clockgrove.actor_activations WHERE status='pending'"),
      )
      .toBe("2");
    // Configuration edits cannot rewrite a committed admission's delivery intent.
    await configure("note", { urgency: "urgent", quietHoursBehavior: "reject" });
    await agent({ op: "fault", phase: null });
    await agent({ op: "release" });
    const [sent, alias] = await Promise.all([first, joined]);
    expect(sent.activationId).toBe(alias.activationId);
    expect(await wake("note", "note-root")).toEqual(sent);
    const transcript = decodeConversationTranscript(
      await post("/v1/runtime/conversations/read", { sessionId: session.sessionId }),
    );
    // The wake ran in the configured session's wake session, leaving the person's session empty.
    expect(transcript.messages).toEqual([]);
    const woken = decodeConversationTranscript(
      await post("/v1/runtime/conversations/read", { sessionId: String(sent.sessionId) }),
    );
    expect(woken.messages.map((message) => message.text)).toEqual([
      "Please send a private note",
      "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
    ]);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.deliveries")).toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("1");
    expect(
      await owner.sql(
        "SELECT receipt->>'status'||'/'||(request->>'urgency')||'/'||(request->>'quietHoursBehavior')||'/'||(receipt->>'sink') FROM clockgrove.deliveries",
      ),
    ).toBe("approved/normal/delay/fake");
    // The wake's reply is delivered on the person's own thread, not the wake session's.
    expect(
      await owner.sql(
        "SELECT (request->'channelBinding'->>'channel')||'/'||(request->'channelBinding'->>'threadId') FROM clockgrove.deliveries",
      ),
    ).toBe("fake/proactive-thread");
    expect(
      await owner.sql(`SELECT count(*) FROM clockgrove.deliveries d JOIN clockgrove.conversation_messages m
      ON m.tenant_id=d.tenant_id AND m.session_id=d.session_id AND m.content_artifact_id=d.content_artifact_id
      WHERE m.role='actor' AND m.author_id='fixture.keeper' AND d.principal_id='principal-runtime'
        AND d.request->>'privacyClass'='conversation' AND d.request->'channelBinding'->>'channel'='fake'`),
    ).toBe("1");
    await expect(
      owner.sql("UPDATE clockgrove.actor_activations SET delivery_intent=NULL"),
    ).rejects.toThrow("activation delivery intent is immutable");
    await consent(false);
    await wake("note", "no-consent-root");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.deliveries WHERE receipt->>'reason'='consent_required' AND status='rejected'",
      ),
    ).toBe("1");
    const now = new Date();
    const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    // Decision: a 20-minute window surrounds now so this short native journey cannot cross a boundary.
    await consent(true, {
      startMinute: (minute + 1440 - 10) % 1440,
      endMinute: (minute + 10) % 1440,
    });
    await configure("quiet");
    await wake("quiet", "quiet-root");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='delayed'"),
    ).toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("1");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.conversation_messages WHERE role='actor'"),
    ).toBe("3");
    expect(
      await owner.sql("SELECT count(DISTINCT actor_id) FROM clockgrove.conversation_sessions"),
    ).toBe("1");
    // The internal retry reads the original receipt even after consent changes.
    expect(
      (
        await owner.withSqlClient((c) =>
          new PostgreSqlGovernedDelivery(c).requestActivation(address, String(sent.activationId)),
        )
      )?.disposition,
    ).toBe("deduplicated");
    expect(await owner.sql("SELECT reserved_units FROM clockgrove.delivery_consent")).toBe("3");
    expect(
      (
        await owner.withSqlClient(async (c) => {
          await c.query("SET ROLE clockgrove_runtime");
          try {
            return await new PostgreSqlGovernedDelivery(c).requestActivation(
              address,
              String(sent.activationId),
            );
          } finally {
            await c.query("RESET ROLE");
          }
        })
      )?.disposition,
    ).toBe("deduplicated");
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command')",
    );
    await expect(
      owner.withSqlClient((c) =>
        new PostgreSqlGovernedDelivery(c).requestActivation(address, String(sent.activationId)),
      ),
    ).rejects.toMatchObject({ code: "delivery_target_invalid" });
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("1");
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-command')",
    );
    const promise = decodeTalkReceipt(
      await post("/v1/runtime/talk", {
        ...owner.scope,
        sessionId: session.sessionId,
        messageId: "commitment",
        text: 'fixture:use world.command {"type":"social.promise","recipientId":"fixture.companion","text":"Meet at the porch","deadline":"8641000000"}',
      }),
    ).command;
    expect(promise).toMatchObject({ status: "committed" });
    const promiseId = promise!.commandId!;
    const reminder = (id: string, named = promiseId) =>
      activationPost("configure", {
        configuration: {
          id,
          sessionId: session.sessionId,
          kind: "scheduled_intention",
          nextWakeAt: Date.now() + 3600000,
          intervalMs: null,
          promiseId: named,
          input: "Remember the pending promise",
          priority: 1,
          enabled: true,
          compiledRoutine: "escalate",
          delivery: { urgency: "normal", quietHoursBehavior: "delay" },
        },
        policy: { allowModel: true, modelBudget: 20 },
      });
    const remind = (id: string, root: string) =>
      activationPost("wake", {
        wake: {
          configurationId: id,
          causalRoot: root,
          reason: { kind: "scheduled_intention", scheduleId: id },
          evidence: "configured promise reminder",
        },
      });
    const receipt = (id: string) =>
      owner.sql(
        `SELECT receipt::text FROM clockgrove.deliveries WHERE dedupe_key='activation:${id}'`,
      );
    await consent(false);
    await reminder("note");
    expect(
      (
        await owner.request("/v1/runtime/activations/wake", {
          version: 1,
          scope: owner.scope,
          actorId,
          wake: {
            configurationId: "note",
            causalRoot: "incompatible-perception",
            reason: { kind: "perception", perceptionId: "seen" },
            evidence: "wrong kind",
          },
        })
      ).status,
    ).toBe(400);
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='incompatible-perception'",
      ),
    ).toBe("0");
    const rejected = await remind("note", "promise-off");
    expect(JSON.parse(await receipt(String(rejected.activationId)))).toMatchObject({
      status: "rejected",
      reason: "consent_required",
      request: { reason: { kind: "promise", id: promiseId } },
    });
    await consent(true);
    await agent({ op: "fault", phase: "hold:context_ready" });
    const approving = remind("note", "promise-approved");
    await expect
      .poll(() =>
        owner.sql(
          "SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE phase='context_ready'",
        ),
      )
      .toBe("1");
    await reminder("note", "missing-promise");
    await agent({ op: "fault", phase: null });
    await agent({ op: "release" });
    const approved = await approving;
    expect(JSON.parse(await receipt(String(approved.activationId)))).toMatchObject({
      status: "approved",
      reason: "allowed",
      sink: "fake",
      request: { reason: { kind: "promise", id: promiseId } },
    });
    await reminder("note");
    await consent(true, { startMinute: (minute + 1430) % 1440, endMinute: (minute + 10) % 1440 });
    const quietPromise = await remind("note", "promise-quiet");
    const delayed = JSON.parse(await receipt(String(quietPromise.activationId)));
    expect(delayed).toMatchObject({
      status: "delayed",
      reason: "quiet_hours",
      request: { reason: { kind: "promise", id: promiseId } },
    });
    const countBefore = await owner.sql("SELECT reserved_units FROM clockgrove.delivery_consent");
    expect(
      (
        await owner.withSqlClient((c) =>
          new PostgreSqlGovernedDelivery(c).requestActivation(
            address,
            String(quietPromise.activationId),
          ),
        )
      )?.disposition,
    ).toBe("deduplicated");
    expect(await owner.sql("SELECT reserved_units FROM clockgrove.delivery_consent")).toBe(
      countBefore,
    );
    const causal = await owner.request("/v1/runtime/causal-chain", {
      schemaVersion: 1,
      ...owner.scope,
      commandId: promiseId,
    });
    expect(causal.status).toBe(200);
    const inspected = decodeCanonicalNode(causal.body) as {
      deliveries: {
        status: string;
        reason: string;
        request: { reason: { kind: string; id: string } };
      }[];
    };
    expect(
      inspected.deliveries
        .map((d) => [d.status, d.reason, d.request.reason.kind, d.request.reason.id])
        .sort(),
    ).toEqual(
      [
        ["approved", "allowed", "promise", promiseId],
        ["delayed", "quiet_hours", "promise", promiseId],
        ["rejected", "consent_required", "promise", promiseId],
      ].sort(),
    );
    // The delay still needs the producer's authority, even though its reason is now promise.
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command')",
    );
    await expect(
      owner.withSqlClient((c) =>
        new PostgreSqlGovernedDelivery(c).resume(
          participant,
          { scope: address.scope, actorId, sessionId: String(quietPromise.sessionId) },
          delayed.request.dedupeKey,
        ),
      ),
    ).rejects.toMatchObject({ code: "delivery_target_invalid" });
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-command')",
    );
    await reminder("note", "missing-promise");
    expect(await remind("note", "promise-missing")).toMatchObject({
      status: "noop",
      outcome: "promise_not_pending",
    });
    await reminder("note");
    await consent(true);
    await activationPost("configure", {
      configuration: {
        id: "alias",
        sessionId: session.sessionId,
        kind: "subscription",
        nextWakeAt: null,
        intervalMs: null,
        eventType: "social.promised",
        input: "A subscribed change",
        priority: 1,
        enabled: true,
        compiledRoutine: "escalate",
        delivery: { urgency: "normal", quietHoursBehavior: "delay" },
      },
      policy: { allowModel: true, modelBudget: 20 },
    });
    const unrelatedEvent = await owner.sql(
      "SELECT event_id FROM clockgrove.events WHERE event_type <> 'social.promised' ORDER BY event_id LIMIT 1",
    );
    for (const [subscriptionId, eventId] of [
      ["alias", ` ${promiseId}:event:0 `],
      ["alias", `${promiseId}:event:0\0`],
      ["different-subscription", `${promiseId}:event:0`],
      ["alias", unrelatedEvent],
    ]) {
      const refused = await owner.request("/v1/runtime/activations/wake", {
        version: 1,
        scope: owner.scope,
        actorId,
        wake: {
          configurationId: "alias",
          causalRoot: "invalid-subscription-cause",
          reason: { kind: "subscription", subscriptionId, eventId },
          evidence: "untrusted cause",
        },
      });
      expect(refused.status).toBe(400);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='invalid-subscription-cause'",
        ),
      ).toBe("0");
    }
    const subscribed = await activationPost("wake", {
      wake: {
        configurationId: "alias",
        causalRoot: "subscribed-promise",
        reason: { kind: "subscription", subscriptionId: "alias", eventId: `${promiseId}:event:0` },
        evidence: "journal promise creation",
      },
    });
    expect(JSON.parse(await receipt(String(subscribed.activationId)))).toMatchObject({
      status: "approved",
      request: { reason: { kind: "subscription", id: `${promiseId}:event:0` } },
    });
    expect(subscribed).toMatchObject({ status: "completed", outcome: "completed" });
    await owner.withSqlClient(async (client) => {
      const store = new PostgreSqlActivations(client);
      const configuration = (await store.configurations(address)).find((c) => c.id === "alias");
      expect(configuration).toBeDefined();
      await store.configure(
        address,
        { ...configuration!, enabled: false },
        { allowModel: true, modelBudget: 20 },
      );
    });
    const otherPromise = decodeTalkReceipt(
      await post("/v1/runtime/talk", {
        ...owner.scope,
        sessionId: session.sessionId,
        messageId: "other-commitment",
        text: 'fixture:use world.command {"type":"social.promise","recipientId":"fixture.companion","text":"Another pending commitment","deadline":"8641000000"}',
      }),
    ).command;
    expect(otherPromise).toMatchObject({ status: "committed" });
    const deferredConfiguration = (id: string) => ({
      id,
      sessionId: session.sessionId,
      kind: "scheduled_intention" as const,
      nextWakeAt: Date.now() + 3600000,
      intervalMs: null,
      promiseId,
      input: "Remember A",
      priority: 1,
      enabled: true,
      compiledRoutine: "escalate" as const,
      delivery: { urgency: "normal" as const, quietHoursBehavior: "delay" as const },
    });
    for (const id of ["edited-promise", "removed-promise"]) {
      await owner.withSqlClient(async (client) => {
        const store = new PostgreSqlActivations(client);
        await store.configure(address, deferredConfiguration(id), {
          allowModel: true,
          modelBudget: 0,
        });
        expect(
          await store.admit(address, {
            configurationId: id,
            causalRoot: id,
            reason: { kind: "scheduled_intention", scheduleId: id },
            evidence: "promise A",
          }),
        ).toMatchObject({
          status: "deferred",
          outcome: "budget_exhausted",
          reason: { kind: "scheduled_intention", promiseId },
        });
      });
    }
    const kept = decodeTalkReceipt(
      await post("/v1/runtime/talk", {
        ...owner.scope,
        sessionId: session.sessionId,
        messageId: "keep-commitment",
        text: `fixture:use world.command ${JSON.stringify({ type: "social.promise-keep", promiseId })}`,
      }),
    ).command;
    expect(kept).toMatchObject({ status: "committed" });
    for (const id of ["edited-promise", "removed-promise"]) {
      await owner.withSqlClient(async (client) => {
        const store = new PostgreSqlActivations(client);
        const { promiseId: _original, ...configuration } = deferredConfiguration(id);
        await store.configure(
          address,
          {
            ...configuration,
            ...(id === "edited-promise" ? { promiseId: otherPromise!.commandId! } : {}),
          },
          { allowModel: true, modelBudget: 20 },
        );
        expect(
          await store.admit(address, {
            configurationId: id,
            causalRoot: id,
            reason: { kind: "scheduled_intention", scheduleId: id },
            evidence: "retry A",
          }),
        ).toMatchObject({
          status: "noop",
          outcome: "promise_not_pending",
          reason: { kind: "scheduled_intention", promiseId },
        });
        expect(
          await client.query(
            "SELECT 1 FROM clockgrove.deliveries WHERE dedupe_key IN (SELECT 'activation:' || activation_id FROM clockgrove.actor_activations WHERE causal_root=$1)",
            [id],
          ),
        ).toMatchObject({ rows: [] });
      });
    }
    expect(await remind("note", "promise-stale")).toMatchObject({
      status: "noop",
      outcome: "promise_not_pending",
    });
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.deliveries WHERE request->'reason'->>'kind'='promise'",
      ),
    ).toBe("3");
  });
}, 240_000);
