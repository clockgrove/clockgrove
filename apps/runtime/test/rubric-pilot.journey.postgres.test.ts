// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Only pilot Talk reaches the gateway, grants decide yard commands and exhausted spend
//   prevents dispatch.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  decodeConversationSession,
  decodeRecordedWhy,
  decodeRunWalk,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local evidence helper has no declarations.
import { recordPilot } from "../../../scripts/ci/record-rubric-pilot.mjs";
// @ts-expect-error -- repository-local evidence helper has no declarations.
import { checkConversation } from "../../../scripts/ci/rubric-pilot-evidence.mjs";
import { judgeResponse } from "./reply-judge.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("routes only pilot Talk, journals rain, refuses an ungranted command and stops before overspend", async () => {
  const requests: string[] = [];
  const pilotTransport = async (request: Request) => {
    // The judge of each reply is asked on the pilot's own key; `requests` counts the replies.
    const judged =
      request.url.endsWith("/decision-model") && judgeResponse(await request.clone().text());
    if (judged) return judged;
    requests.push(request.url);
    const input =
      requests.length === 1
        ? { type: "world.weather.set", rainIntensity: "6700" }
        : {
            type: "resource.transfer",
            fromObjectId: "beacon.cistern",
            toObjectId: "beacon.larder",
            kind: "water",
          };
    const delta = JSON.stringify({
      reply: [{ text: "I'll ask for that change." }],
      command: { capability: "world.command", input: JSON.stringify(input) },
    });
    return new Response(
      [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta },
        { type: "text-end", id: "t" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 50, text: 50, reasoning: 0 },
          },
        },
      ]
        .map((part) => `data: ${JSON.stringify(part)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  await runNativeWorldOwnerJourney(
    "fixture",
    async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships
       SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
           persona_id = 'persona-caretaker',
           privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'
       WHERE principal_id='principal-runtime'`);
      const post = async (path: string, fields: object) => {
        const result = await owner.request(
          `/v1/runtime/${path}`,
          { version: 1, ...owner.scope, ...fields },
          "local-reader-session",
        );
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body;
      };
      const session = async (actorId: string) =>
        decodeConversationSession(await post("conversations/create", { actorId })).sessionId;
      const say = async (sessionId: string, messageId: string, text: string) =>
        decodeTalkReceipt(await post("talk", { sessionId, messageId, text }));
      const pilot = await session("beacon.pilot");
      const member = "local-reader-session";
      const fault = (phase: string | null) =>
        owner.request(
          "/actor-agent",
          {
            version: 1,
            ...owner.scope,
            scope: owner.scope,
            actorId: "beacon.pilot",
            op: "fault",
            phase,
          },
          member,
        );
      expect((await fault("accepted")).status).toBe(200);
      const messageId = "activation:person";
      const text = "Set rain intensity to 6700.";
      expect(
        await owner.request(
          "/v1/runtime/talk",
          { version: 1, ...owner.scope, sessionId: pilot, messageId, text },
          member,
        ),
      ).toEqual({ status: 503, body: { error: "turn_interrupted" } });
      expect((await fault(null)).status).toBe(200);
      await post("turns/status", { sessionId: pilot, messageId });
      await expect
        .poll(() =>
          owner.sql(
            `SELECT phase FROM clockgrove.conversation_turn_fibers WHERE session_id='${pilot}' AND message_id='${messageId}'`,
          ),
        )
        .toBe("completed");
      const rain = await say(pilot, messageId, text);
      const endpoint = "https://ai-gateway.vercel.sh/v4/ai/language-model";
      expect(requests).toEqual([endpoint]);
      const walk = decodeRunWalk(await post("runs/inspect", { sessionId: pilot, turn: 1 }));
      expect(
        walk.runs.flatMap((run) => run.steps.filter((step) => step.kind === "model_attempt")),
      ).toMatchObject([
        {
          status: "succeeded",
          model: "claude-opus-5.5",
          inputTokens: 100,
          outputTokens: 50,
          costMicrousd: 1400,
        },
      ]);
      expect(rain.command).toMatchObject({ capability: "world.command", status: "committed" });
      const commandId = rain.command?.commandId;
      expect(
        decodeCanonicalNode(
          JSON.parse(
            await owner.sql(
              `SELECT payload->'kernelEvent' FROM clockgrove.events WHERE command_id='${commandId}' AND event_type='weather.changed'`,
            ),
          ),
        ),
      ).toMatchObject({
        attribution: { effectiveActorId: "beacon.pilot" },
        payload: { rainIntensity: 6700 },
      });
      expect(decodeRecordedWhy(await post("why", { commandId }))).toMatchObject({
        commandId,
        receiptStatus: "committed",
      });

      const peer = await say(await session("beacon.master"), "hello", "Hello.");
      expect(peer.turn.model).toBe("scripted-fixture-v1");
      expect(requests).toEqual([endpoint]);
      expect(
        (await say(pilot, "transfer", "Move some water into the larder.")).command,
      ).toMatchObject({ status: "refused", code: "not_granted", commandId: null });
      expect(requests).toEqual([endpoint, endpoint]);

      await owner.sql("UPDATE clockgrove.pilot_world_budgets SET reserved_microusd=5000000");
      const exhausted = await say(pilot, "over", "Set rain intensity to 1000.");
      expect(exhausted.reply.text).toBe("Model cost budget exhausted. No model was called.");
      const refusal = decodeRunWalk(await post("runs/inspect", { sessionId: pilot, turn: 3 }));
      expect(refusal.runs).toMatchObject([{ outcomeCode: "cost_budget_exhausted" }]);
      expect(exhausted.command).toBeUndefined();
      expect(requests).toEqual([endpoint, endpoint]);

      const directory = await mkdtemp(path.join(tmpdir(), "pilot-"));
      try {
        const out = path.join(directory, "conversation.json");
        const deploy = {
          commit: "a".repeat(40),
          runId: "123",
          completedAt: "2020-01-01T00:00:00Z",
        };
        await recordPilot({ post, sessionId: pilot, deploy, out });
        expect((await stat(out)).mode & 0o777).toBe(0o600);
        const record = JSON.parse(await readFile(out, "utf8"));
        expect(checkConversation(record)).toBe(pilot);
        expect(record).toMatchObject({
          candidate: deploy.commit,
          deploy,
          transcript: {
            session: { sessionId: pilot },
            messages: [
              { text },
              { command: { status: "committed", commandId } },
              { text: "Move some water into the larder." },
              { command: { status: "refused", code: "not_granted" } },
              { text: "Set rain intensity to 1000." },
              { text: exhausted.reply.text },
            ],
          },
          walks: [walk, { entry: { sessionId: pilot, turn: 2 } }, refusal],
          why: [{ commandId, receiptStatus: "committed" }],
          costMicrousd: 2800,
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    { pilotTransport },
  );
}, 120_000);
