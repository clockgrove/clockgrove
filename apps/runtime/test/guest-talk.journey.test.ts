// test-tier: 0
// test-seconds: 5
// test-claim: A guest's talk speaks for no resident moderation silenced and conveys a warning; words a
//  spent budget left unjudged get the author's line and are kept nowhere; a caller's own correlation
//  ID reaches no log or command.

import type { ConversationRefusalCode } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it, vi } from "vitest";
import { encodeTalkFrame } from "../src/conversations.js";
import { moderationShadowPolicy } from "../src/moderation-shadow.js";
import type { SpendAdmission } from "../src/usage-admission.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { authenticationFixture } from "./auth-fixture.js";
import { trustedTestContext } from "./trusted-context.js";

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};
const KEEPER = "fixture.keeper";
const PLAIN = "I must see to my lamps first.";
const WORDS = "Good evening, Keeper.";

/** One guest's talk: its turn is refused as `turn`, and moderation, asked apart, answers `moderation`. */
async function talk({
  turn = "conversation_full",
  moderation,
  admission = { admitted: true },
  correlation,
}: {
  turn?: ConversationRefusalCode;
  moderation?: ConversationRefusalCode;
  admission?: SpendAdmission;
  correlation?: string;
}) {
  const fixture = authenticationFixture(undefined, "observer");
  const principalId = decodeOpaqueId("guest:one", "PrincipalId");
  const { authenticator } = fixture;
  for (const step of ["identify", "identifyAct"] as const) {
    const identify = authenticator[step].bind(authenticator);
    vi.spyOn(authenticator, step).mockImplementation(async (request) => ({
      ...(await identify(request)),
      principalId,
    }));
  }
  vi.spyOn(authenticator, "authorize").mockResolvedValue(
    constructTrustedExecutionContext({
      ...trustedTestContext(),
      principalId,
      worldMembershipId: decodeOpaqueId("membership-one", "WorldMembershipId"),
      personaId: decodeOpaqueId("persona-one", "WorldPersonaId"),
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    }),
  );
  const kept: unknown[] = [];
  const submitted: { type: string; payload: Record<string, unknown> }[] = [];
  const keep = async (value: unknown) => void kept.push(value);
  const store = {
    open: async (_participant: unknown, input: unknown) => {
      await keep(input);
      return { sessionId: "session-one", disclosure: "Played by a model" };
    },
    turnModeration: async () => moderation,
  };
  const worker = new RuntimeWorker(
    authenticator,
    {
      getSpace: () => {
        throw new Error("must not route");
      },
      observation: {
        observe: async () => {
          throw new Error("must not observe");
        },
        select: async () =>
          ({ physical: { lifecycle: "alive", conversationMode: "cognitive" } }) as never,
      },
      conversations: (async (operation: (value: unknown) => unknown) => operation(store)) as never,
      turns: {
        talk: async (...request: unknown[]) => {
          await keep(request);
          return new Response(
            encodeTalkFrame({
              type: "refused",
              status: 409,
              error: turn,
            }) as Uint8Array<ArrayBuffer>,
          ).body;
        },
      } as never,
      worldCommands: {
        plainLine: async () => PLAIN,
        prepareBuilt: async (
          _scope: unknown,
          _principal: unknown,
          _id: unknown,
          build: (fields: object) => unknown,
        ) => ({
          tenantMember: true,
          ready: true,
          input: build({ epochs: { routingEpoch: 1n, authorityEpoch: 1n } }),
        }),
        submit: async (input: { command: (typeof submitted)[number] & { commandId: string } }) => {
          await keep(input);
          submitted.push(input.command);
          return {
            commandId: input.command.commandId,
            outcome: "committed",
            value: { status: "committed", revision: "1" },
            events: [{ payload: { witnesses: [KEEPER] } }],
          };
        },
      } as unknown as NonNullable<RuntimeOwnerBindings["worldCommands"]>,
      personalDetails: {
        world: async () => ({ names: [], places: [], open: true }),
        judges: () => true,
        admit: async () => admission,
        decider: () => ({
          pick: async () => ({
            status: "completed",
            label: "allow",
            confidence: 0.9,
            answers: {},
            model: "test/judge",
            latencyMs: 1,
            costMicrousd: 0,
          }),
        }),
        policy: moderationShadowPolicy(
          JSON.stringify({ modelAlias: "judge", model: "test/judge" }),
        ),
        optOut: false,
        secret: "a-test-personal-details-key",
      },
    },
    { log: (record: unknown) => kept.push(record) } as never,
  );
  const response = await worker.fetch(
    new Request("http://runtime.test/v1/runtime/guests/talk", {
      method: "POST",
      headers: {
        authorization: `Bearer ${fixture.event.credential}`,
        "content-type": "application/json",
        ...(correlation !== undefined && { "x-correlation-id": correlation }),
      },
      body: JSON.stringify({
        version: 1,
        ...SCOPE,
        actorId: KEEPER,
        messageId: "talk-one",
        text: WORDS,
      }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    lines: submitted.map(({ type, payload }) => [type, payload.text]),
    kept: JSON.stringify(kept, (_key, value) => (typeof value === "bigint" ? `${value}` : value)),
  };
}

const spent: SpendAdmission = { admitted: false, cause: "usage_budget_exhausted" } as never;

it("speaks for no resident moderation silenced, and tells the guest its warning", async () => {
  const asked = ["visitor.say", WORDS];
  // Any other refusal is answered in the author's words.
  const plain = await talk({});
  expect(plain.body).toMatchObject({ reply: { actorId: KEEPER, text: PLAIN } });
  expect(plain.body.code).toBeUndefined();
  expect(plain.lines).toEqual([asked, ["visitor.answer", PLAIN]]);
  for (const turn of [
    "conversation_muted",
    "principal_warned",
    "principal_suspended",
    "principal_rate_limited",
  ] as const) {
    const refused = await talk({ turn });
    expect(refused.body).toMatchObject({ reply: null, code: turn, reason: expect.any(String) });
    expect(refused.lines).toEqual([asked]);
  }
  expect((await talk({ turn: "principal_warned" })).body.reason).toContain("warns you");
  // A full conversation is refused before its mute is read, and the mute still holds.
  const full = await talk({ moderation: "conversation_muted" });
  expect(full.body).toMatchObject({ reply: null, code: "conversation_muted" });
  expect(full.lines).toEqual([asked]);
});

it("answers words a spent budget left unjudged with the author's line, and keeps them nowhere", async () => {
  const answered = await talk({ admission: spent });
  expect([answered.status, answered.body]).toEqual([
    200,
    {
      version: 1,
      said: null,
      reply: { actorId: KEEPER, text: PLAIN },
      reason: "Your words were not said or kept. Try again later.",
      disclosure: "Played by a model",
    },
  ]);
  expect(answered.lines).toEqual([["visitor.answer", PLAIN]]);
  expect(answered.kept).not.toContain(WORDS);
  // A muted resident says nothing then either.
  const muted = await talk({ admission: spent, moderation: "conversation_muted" });
  expect(muted.body).toMatchObject({ said: null, reply: null, code: "conversation_muted" });
  expect(muted.lines).toEqual([]);
  // A judge that could not be reached still holds the words, to be sent again.
  const held = await talk({ admission: { admitted: false, cause: "usage_admission_unavailable" } });
  expect([held.status, held.body.error]).toEqual([503, "personal-details-unavailable"]);
  expect(held.lines).toEqual([]);
});

it("keeps a caller's own correlation ID out of the log and the commands unless it is generated", async () => {
  const email = "jane.quarrie@example.com";
  const named = await talk({ correlation: email });
  expect(named.status).toBe(200);
  expect(named.kept).not.toContain(email);
  const generated = `correlation-${crypto.randomUUID()}`;
  expect((await talk({ correlation: generated })).kept).toContain(generated);
});
