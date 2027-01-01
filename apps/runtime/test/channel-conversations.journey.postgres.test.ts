// test-tier: 1
// test-seconds: 5.5
// test-claim: Verified channel threads normalize into private Talk, keep their actions and collapse
//   exact retries
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { readFile } from "node:fs/promises";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeOpaqueId,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { PostgreSqlArtifactStore, WebCryptoKeyring } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { FakeConversationAdapter } from "../src/channel-adapters.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/channel-conversations.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "owns channel PostgreSQL and actor runtime",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(`UPDATE clockgrove.world_memberships SET
        grants=array_append(grants,'runtime:world-observe'),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}';
        INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
          SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
        INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',roles,grants,privacy_ceiling,now()
          FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
      },
    });
  },
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "normalizes verified channel threads, preserves actions and collapses exact retries",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object, token = "local-reader-session") =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, token);
      const fake = new FakeConversationAdapter(async (path, body) => {
        const result = await owner.request(path, body);
        expect(result.status).toBe(200);
        return result.body;
      }, decodeBrowserScope(owner.scope));
      const browser = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
      );
      const concurrent = await Promise.all([
        fake.create("fixture.keeper", "same-thread"),
        fake.create("fixture.keeper", "same-thread"),
      ]);
      const session = decodeConversationSession(concurrent[0]);
      expect(concurrent.map((v) => decodeConversationSession(v).sessionId)).toEqual([
        session.sessionId,
        session.sessionId,
      ]);
      const cli = decodeConversationSession(
        (
          await post("/v1/runtime/conversations/create", {
            actorId: "fixture.keeper",
            channel: "cli",
            threadId: "same-thread",
          })
        ).body,
      );
      expect([
        browser.channel,
        session.channel,
        cli.channel,
        session.threadId,
        session.actorId,
        cli.actorId,
      ]).toEqual(["default", "fake", "cli", "same-thread", "fixture.keeper", "fixture.keeper"]);
      expect(new Set([browser.sessionId, session.sessionId, cli.sessionId]).size).toBe(3);
      const receipt = decodeTalkReceipt(
        await fake.talk(session.sessionId, "fake-1", "private fake note", {
          sourceIdentityAssertion: { kind: "authenticated_session", subject: "identity-runtime" },
        }),
      );
      expect([receipt.type, receipt.reply.authorId, receipt.reply.text, receipt.turn.turn]).toEqual(
        [
          "private_caretaker_talk",
          "fixture.keeper",
          "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
          1,
        ],
      );
      expect(
        decodeTalkReceipt(await fake.talk(session.sessionId, "fake-1", "private fake note")),
      ).toEqual(receipt);
      const keyring = await WebCryptoKeyring.fromJson(
        JSON.stringify({
          version: 1,
          current: "native-kek-1",
          keys: { "native-kek-1": Buffer.alloc(32, 7).toString("base64url") },
        }),
      );
      const envelope = await owner.withSqlClient(async (client) => {
        const result = await client.query(
          `SELECT partition_id FROM clockgrove.conversation_sessions WHERE session_id=$1`,
          [session.sessionId],
        );
        const artifact = await new PostgreSqlArtifactStore(client, { keyring }).get(
          {
            tenantId: session.scope.tenantId,
            principalId: session.participants[0]!.principalId,
            privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
          },
          {
            ...session.scope,
            partitionId: String((result.rows[0] as { partition_id: string }).partition_id) as never,
            artifactId: decodeOpaqueId(`${session.sessionId}:inbound:fake-1`, "ArtifactId"),
          },
        );
        return JSON.parse(new TextDecoder().decode(artifact.bytes));
      });
      expect(envelope).toEqual({
        version: 1,
        sourceIdentityAssertion: { kind: "authenticated_session", subject: "identity-runtime" },
        resolvedPrincipal: "principal-runtime",
        scope: session.scope,
        actorId: "fixture.keeper",
        participants: [{ principalId: "principal-runtime", personaId: "persona-runtime" }],
        channel: "fake",
        threadId: "same-thread",
        action: "talk",
        privacyPolicy: "conversation",
        contentParts: [{ type: "text", artifactId: `${session.sessionId}:message:fake-1` }],
        mediaReferences: [],
        replyMetadata: null,
        authorityMode: "member",
        idempotencyKey: "fake-1",
      });
      expect(
        await post("/v1/runtime/talk", {
          sessionId: session.sessionId,
          messageId: "fake-1",
          text: "private fake note",
          ingress: { replyMetadata: { messageId: "fake-1:reply" } },
        }),
      ).toEqual({ status: 409, body: { error: "message_id_reused" } });
      expect(
        await post("/v1/runtime/talk", {
          sessionId: session.sessionId,
          messageId: "forged",
          text: "secret",
          ingress: {
            sourceIdentityAssertion: {
              kind: "authenticated_session",
              subject: "identity-outsider",
            },
          },
        }),
      ).toEqual({ status: 403, body: { error: "channel_identity_unverified" } });
      expect(
        (
          await post("/v1/runtime/talk", {
            sessionId: session.sessionId,
            messageId: "media",
            text: "secret",
            ingress: { mediaReferences: ["unverified-media"] },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await post(
            "/v1/runtime/conversations/read",
            { sessionId: session.sessionId },
            "outsider-session-token",
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await post(
            "/v1/runtime/talk",
            { sessionId: session.sessionId, messageId: "unverified", text: "secret" },
            "unverified-identity",
          )
        ).status,
      ).toBe(401);
      const said = (await fake.say(
        "fixture.keeper",
        "same-thread",
        "fake-say",
        "public request",
      )) as { type: string };
      expect(said.type).toBe("public_say");
      expect(
        (
          await post("/v1/runtime/say", {
            actorId: "fixture.keeper",
            messageId: "forged-say",
            text: "request",
            channel: "fake",
            ingress: {
              sourceIdentityAssertion: {
                kind: "authenticated_session",
                subject: "identity-outsider",
              },
            },
          })
        ).status,
      ).toBe(403);
      const transcript = decodeConversationTranscript(
        (await post("/v1/runtime/conversations/read", { sessionId: session.sessionId })).body,
      );
      expect([transcript.messages.map((m) => m.text), transcript.turns.length]).toEqual([
        [
          "private fake note",
          "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
        ],
        1,
      ]);
      const empty = decodeConversationTranscript(
        (await post("/v1/runtime/conversations/read", { sessionId: browser.sessionId })).body,
      );
      expect([empty.messages, empty.turns]).toEqual([[], []]);
      expect((await owner.sql(`SELECT count(*) FROM clockgrove.channel_bindings`)).trim()).toBe(
        "3",
      );
      expect(
        (
          await owner.sql(
            `SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE inbound_artifact_id IS NOT NULL`,
          )
        ).trim(),
      ).toBe("1");

      // Issue 2085: the engine lists no channels; any handle carries a conversation, kept off the journal.
      const handle = "+1 555 0100@news.any-app.example";
      const open = (channel: string) =>
        post("/v1/runtime/conversations/create", { actorId: "fixture.keeper", channel });
      const opaque = decodeConversationSession((await open(handle)).body);
      expect(opaque.channel).toBe(handle);
      const heard = { sessionId: opaque.sessionId, messageId: "opaque-1", text: "any app" };
      expect((await post("/v1/runtime/talk", heard)).status).toBe(200);
      expect((await open("x".repeat(257))).status).toBe(400);
      expect(
        (
          await owner.sql(`SELECT
        (SELECT request#>>'{channelBinding,channel}' FROM clockgrove.deliveries
          WHERE session_id='${opaque.sessionId}') || '/' ||
        (SELECT count(*) FROM clockgrove.events e WHERE strpos(e::text,'news.any-app.example')>0)
      `)
        ).trim(),
      ).toBe(`${handle}/0`);

      // A thread opened before the upgrade without naming a channel is stored as `browser`. Run the
      // released upgrade over such rows: a retry that names none still reaches the same session.
      const create = (fields: object) =>
        post("/v1/runtime/conversations/create", { actorId: "fixture.keeper", ...fields });
      const before = [];
      for (const threadId of ["kept", "gone"])
        before.push(
          decodeConversationSession((await create({ channel: "browser", threadId })).body)
            .sessionId,
        );
      await owner.sql(`ALTER TABLE clockgrove.channel_bindings DROP COLUMN unnamed;
        ${await readFile(new URL("../../../db/migrations/29.sql", import.meta.url), "utf8")}`);
      for (const channel of [{}, { channel: "browser" }])
        expect(
          decodeConversationSession((await create({ ...channel, threadId: "kept" })).body)
            .sessionId,
        ).toBe(before[0]);
      await post("/v1/runtime/conversations/delete", { sessionId: before[1] });
      expect((await create({ threadId: "gone" })).body).toMatchObject({
        error: "channel_thread_reused",
      });
      const agent = (fields: object) =>
        post("/actor-agent", {
          scope: owner.scope,
          actorId: "fixture.keeper",
          ...fields,
        });
      await agent({ op: "fault", phase: "hold:model_running" });
      const heldInput = {
        sessionId: session.sessionId,
        messageId: "held",
        text: "held private note",
      };
      const holding = post("/v1/runtime/talk", heldInput);
      try {
        await expect
          .poll(
            async () =>
              (
                await post("/v1/runtime/turns/status", {
                  sessionId: session.sessionId,
                  messageId: "held",
                })
              ).body,
          )
          .toMatchObject({ phase: "model_running" });
        expect(
          await post("/v1/runtime/talk", {
            ...heldInput,
            ingress: { replyMetadata: { messageId: "fake-1:reply" } },
          }),
        ).toEqual({ status: 409, body: { error: "message_id_reused" } });
        expect(
          await post("/v1/runtime/talk", {
            ...heldInput,
            ingress: {
              sourceIdentityAssertion: {
                kind: "authenticated_session",
                subject: "identity-outsider",
              },
            },
          }),
        ).toEqual({ status: 403, body: { error: "channel_identity_unverified" } });
      } finally {
        await agent({ op: "fault", phase: null });
        await agent({ op: "release" });
      }
      expect((await holding).status).toBe(200);
      expect(
        (
          await owner.sql(`SELECT
        (SELECT count(*) FROM clockgrove.conversation_messages WHERE session_id='${session.sessionId}'
          AND message_id IN ('held','held:reply')) || '/' ||
        (SELECT count(*) FROM clockgrove.conversation_turns WHERE session_id='${session.sessionId}' AND turn=2)
      `)
        ).trim(),
      ).toBe("2/1");
    });
  },
  240_000,
);
