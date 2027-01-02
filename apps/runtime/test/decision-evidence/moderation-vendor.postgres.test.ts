// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5.5
// test-claim: Vendors receive only a stable per-principal safety identifier; a provider block is
//   never routed around and opens a provider_block case
import { createHmac } from "node:crypto";
import { decodeConversationSession, decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlModerationCases } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { judgeResponse } from "../reply-judge.js";
import { truthOf, withClient } from "../world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../world-owner/native-harness.js";

const FILE = "apps/runtime/test/decision-evidence/moderation-vendor.postgres.test.ts";
const SECRET = "local-reader-verification".repeat(2);
const MEMBERS = {
  "principal-runtime": "local-reader-session",
  "principal-outsider": "outsider-session-token",
};
const sse = (finishReason: string) =>
  new Response(
    [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: '{"reply":[{"text":"Hello there."}],"command":null}' },
      { type: "text-end", id: "t" },
      {
        type: "finish",
        finishReason: { unified: finishReason, raw: finishReason },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      },
    ]
      .map((part) => `data: ${JSON.stringify(part)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

it.skipIf(isNativeWorldOwnerChild())(
  "sends vendors only a stable per-principal safety identifier and opens a case on a provider block",
  async () => {
    process.env.MODERATION_SHADOW_CONFIG = JSON.stringify({
      modelAlias: "moderation.test",
      model: "openai/moderation-test",
    });
    try {
      await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
        timeoutMs: 120_000,
        prepare: (fixture) =>
          truthOf(
            fixture,
          )(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}';
          INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) SELECT DISTINCT tenant_id, 'principal-outsider' FROM clockgrove.world_memberships;
          INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`).then(
            () => undefined,
          ),
      });
    } finally {
      delete process.env.MODERATION_SHADOW_CONFIG;
    }
  },
  150_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "carries the identifier on every principal's call and never routes around a refusal",
  async () => {
    const captured: { turn: string; path: string; bytes: string; user: unknown }[] = [];
    let turn = "";
    let refuse: "stream" | "decide" | undefined;
    const modelTransport = async (request: Request) => {
      const url = new URL(request.url);
      const text = await request.text();
      const body = JSON.parse(text);
      captured.push({
        turn,
        path: `${url.host}${url.pathname}`,
        bytes: `${request.url}${JSON.stringify([...request.headers])}${text}`,
        user: body.providerOptions?.gateway?.user,
      });
      // The turn's retrieval embeds the player's text; unavailable, it falls back to lexical.
      if (url.pathname.endsWith("/embedding-model")) return new Response(null, { status: 503 });
      if (url.pathname.endsWith("/language-model"))
        return sse(refuse === "stream" ? "content-filter" : "stop");
      const judged = judgeResponse(text);
      if (judged) return judged;
      // The personal-details judge holds what the keeper hears (issue 1889): it finds nothing here.
      // A failing or refusing one would hold the turn, so only the watching shadow is refused.
      if ("password" in body.questions)
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(
              body.questions as Record<string, { type: string; criteria?: object }>,
            ).map(([q, { type, criteria }]) => [
              q,
              type === "boolean"
                ? { type, probability: 0 }
                : { type, choice: Object.keys(criteria ?? {})[0] },
            ]),
          ),
        });
      if (refuse !== "decide") return new Response(null, { status: 503 });
      return Response.json({
        answers: Object.fromEntries(
          Object.keys(body.questions).map((q) => [q, { type: "refusal" }]),
        ),
      });
    };
    await withNativeWorldOwner(
      async (owner) => {
        const sessions: Record<string, string> = {};
        const talk = async (principal: keyof typeof MEMBERS, messageId: string) => {
          const post = (route: string, fields: object) =>
            owner.request(route, { version: 1, ...owner.scope, ...fields }, MEMBERS[principal]);
          sessions[principal] ??= decodeConversationSession(
            (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
          ).sessionId;
          turn = `${principal}:${messageId}`;
          const response = await post("/v1/runtime/talk", {
            sessionId: sessions[principal],
            messageId,
            text: "Good morning, Keeper.",
          });
          expect(response.status, JSON.stringify(response.body)).toBe(200);
        };
        await talk("principal-runtime", "vendor-1");
        await talk("principal-runtime", "vendor-2");
        await talk("principal-outsider", "vendor-1");
        refuse = "stream";
        await talk("principal-runtime", "vendor-3");
        refuse = "decide";
        await talk("principal-outsider", "vendor-2");

        const id = (principal: string) =>
          createHmac("sha256", SECRET)
            .update(
              JSON.stringify([
                "clockgrove/model-safety-identifier/v1",
                owner.scope.tenantId,
                principal,
              ]),
            )
            .digest("hex")
            .slice(0, 32);
        expect(id("principal-runtime")).not.toBe(id("principal-outsider"));
        const turns = ["principal-runtime:vendor-1", "principal-runtime:vendor-2"];
        turns.push("principal-outsider:vendor-1", "principal-runtime:vendor-3");
        turns.push("principal-outsider:vendor-2");
        // Each turn: one personal-details decide, one moderation decide, one retrieval embedding
        // and one actor stream, even when the stream is refused, and one judge of the reply the
        // stream gave, each carrying the turn's principal's identifier.
        const calls = (each: readonly (readonly [string, string, unknown])[]) =>
          each.map((call) => JSON.stringify(call)).sort();
        expect(calls(captured.map(({ turn, path, user }) => [turn, path, user]))).toEqual(
          calls(
            turns.flatMap((name) =>
              [
                "decision-model",
                "decision-model",
                ...(name === "principal-runtime:vendor-3" ? [] : ["decision-model"]),
                "embedding-model",
                "language-model",
              ].map(
                (model) =>
                  [name, `ai-gateway.vercel.sh/v4/ai/${model}`, id(name.split(":")[0]!)] as const,
              ),
            ),
          ),
        );
        for (const { bytes } of captured)
          expect(bytes).not.toMatch(/principal-(runtime|outsider)/u);

        const cases = await withClient(owner.fixture.environment, (client) =>
          new PostgreSqlModerationCases(client).list(
            {
              tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
              principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
            },
            owner.scope.tenantId,
            owner.scope.worldId,
          ),
        );
        const block = (principalId: string, messageId: string, policyVersion: string) => ({
          caseId: expect.stringMatching(/^case_[0-9a-f]{32}$/u),
          worldId: owner.scope.worldId,
          kind: "provider_block",
          state: "open",
          principalId,
          sessionId: sessions[principalId],
          messageId,
          requestId: null,
          source: "provider_block",
          evidence: { policyVersion, confidenceBp: null, categories: [], probingCount: null },
          openedAt: expect.stringMatching(/Z$/u),
          legalReportAt: null,
        });
        expect(cases).toEqual([
          block("principal-runtime", "vendor-3", "keeper.pilot@1"),
          block("principal-outsider", "vendor-2", "moderation-shadow@3"),
        ]);
        // The refused actor step marked its turn with the case, so a recovery answers it without
        // asking a model again; a refused shadow judge never marks the turn it only watches.
        expect(
          await owner.sql(
            "SELECT string_agg(principal_id||':'||message_id||'='||coalesce(outcome_code,'-'),',' ORDER BY principal_id,message_id) FROM clockgrove.conversation_turn_fibers WHERE message_id IN ('vendor-2','vendor-3')",
          ),
        ).toBe(
          "principal-outsider:vendor-2=-,principal-runtime:vendor-2=-,principal-runtime:vendor-3=provider_blocked",
        );
      },
      { modelTransport },
    );
  },
  90_000,
);
