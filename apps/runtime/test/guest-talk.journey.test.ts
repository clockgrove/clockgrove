// test-tier: 0
// test-seconds: 5
// test-claim: A guest's talk speaks for no resident moderation silenced and conveys a warning; words the
//  judge left unjudged get the author's line and are kept nowhere; a caller's own correlation
//  ID reaches no log or command; a talk that was answered is answered the same once its resident is
//  dead; an act chosen from a guest's words is bound to the room they were said in, and to the
//  invitations it rewrites; a guest who comes back into play with their words is answered, and never
//  told who went after them; a sound made at a resident who could not answer is made once, however
//  often it is asked for.

import { type ConversationRefusalCode, SpeechNeedsCheck } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it, vi } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { encodeTalkFrame } from "../src/conversations.js";
import { moderationShadowPolicy } from "../src/moderation-shadow.js";
import type { SpendAdmission } from "../src/usage-admission.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { type WorldCommandInput, worldCommandBytes } from "../src/world-commands.js";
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

interface Submitted {
  readonly visitorSpaceId?: string;
  readonly visitorInvited?: object;
  readonly command: {
    commandId: string;
    type: string;
    payload: Record<string, unknown>;
    issuedAt: string;
    context: object;
    expected: { partitionRevision?: bigint };
  };
}

/** One guest: a turn is refused as `turn`, and moderation, asked apart, answers `moderation`. */
function guest({
  player = false,
  turn = "conversation_full",
  moderation,
  admission = { admitted: true },
  chosen,
  events = [{ payload: { witnesses: [KEEPER] } }],
}: {
  player?: boolean;
  turn?: ConversationRefusalCode;
  moderation?: ConversationRefusalCode;
  admission?: SpendAdmission;
  /** The act an attempt's words become. */
  chosen?: object;
  /** What every act is recorded as. */
  events?: readonly object[];
} = {}) {
  const fixture = authenticationFixture(undefined, "observer");
  const principalId = decodeOpaqueId("guest:one", "PrincipalId");
  const { authenticator } = fixture;
  for (const step of ["identify", "identifyAct"] as const) {
    const identify = authenticator[step].bind(authenticator);
    vi.spyOn(authenticator, step).mockImplementation(
      async (request: Request, readBody?: () => Promise<unknown>) => ({
        ...(await identify(request, readBody)),
        principalId,
      }),
    );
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
  const submitted: Submitted[] = [];
  const receipts = new Map<string, unknown>();
  const resident: { lifecycle: string; conversationMode?: string } = {
    lifecycle: "alive",
    conversationMode: "cognitive",
  };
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
        select: async () => ({ physical: resident }) as never,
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
        submitUnheard: async () => {
          throw new SpeechNeedsCheck(player);
        },
        plainLine: async () => PLAIN,
        prepare: async () => ({ tenantMember: true, ready: true }),
        prepareBuilt: async (
          _scope: unknown,
          principal: string,
          id: string,
          build: (fields: object) => WorldCommandInput,
          options: { revision?: true } = {},
        ) => {
          // As the owner does: a retry is rebuilt from the first attempt's fields, byte for byte.
          const prior = submitted.find(({ command }) => command.commandId === id);
          const input = build({
            epochs: { routingEpoch: 1n, authorityEpoch: 1n },
            ...(options.revision && { expectedRevision: 1n }),
            ...(prior && {
              issuedAt: prior.command.issuedAt,
              context: prior.command.context,
              expectedRevision: prior.command.expected.partitionRevision,
            }),
          });
          if (prior)
            expect(worldCommandBytes(input, principal)).toEqual(
              worldCommandBytes(prior as never, principal),
            );
          return {
            tenantMember: true,
            ready: true,
            input,
            ...(receipts.has(id) && { stored: receipts.get(id) }),
          };
        },
        submit: async (input: Submitted) => {
          await keep(input);
          submitted.push(input);
          const { commandId, type } = input.command;
          const receipt = {
            commandId,
            outcome: "committed",
            value: {
              status: "committed",
              revision: "1",
              ...(type === "visitor.referee" && { chosen, visitorSpaceId: "room-said-in" }),
            },
            events,
          };
          receipts.set(commandId, receipt);
          return receipt;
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
        secret: crypto.randomUUID(),
      },
    },
    { log: (record: unknown) => kept.push(record) } as never,
  );
  const post = async (path: string, body: object, correlation?: string) => {
    const response = await worker.fetch(
      new Request(`http://runtime.test${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fixture.event.credential}`,
          "content-type": "application/json",
          ...(correlation !== undefined && { "x-correlation-id": correlation }),
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const say = (messageId = "talk-one", correlation?: string) =>
    post(
      "/v1/runtime/guests/talk",
      { version: 1, ...SCOPE, actorId: KEEPER, messageId, text: WORDS },
      correlation,
    );
  return { kept, submitted, resident, post, say };
}

/** That guest's one talk. */
async function talk({
  correlation,
  ...options
}: Parameters<typeof guest>[0] & { correlation?: string }) {
  const { kept, submitted, say } = guest(options);
  return {
    ...(await say(undefined, correlation)),
    lines: submitted.map(({ command: { type, payload } }) => [type, payload.text]),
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

it("answers words the judge left unjudged with the author's line, and keeps them nowhere", async () => {
  const answered = await talk({ admission: spent });
  expect([answered.status, answered.body]).toEqual([
    200,
    {
      version: 1,
      said: null,
      reply: {
        actorId: KEEPER,
        text: PLAIN,
        sources: [
          {
            claim: PLAIN,
            words: "I've always known it",
            how: { way: "told", tellerId: "pack-author" },
          },
        ],
      },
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
  const admission = { admitted: false, cause: "usage_admission_unavailable" } as const;
  const outage = await talk({ admission });
  expect(outage.body).toEqual(answered.body);
  expect(outage.lines).toEqual([["visitor.answer", PLAIN]]);
  expect(outage.kept).not.toContain(WORDS);
  const held = await talk({ admission, player: true });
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

it("answers a finished talk again after its resident dies, and starts no other", async () => {
  const { resident, say, submitted } = guest();
  const first = await say();
  expect(first).toMatchObject({ status: 200, body: { reply: { text: PLAIN } } });
  resident.lifecycle = "dead";
  expect(await say()).toEqual(first);
  expect(await say("talk-two")).toEqual({
    status: 409,
    body: { error: "conversation_not_active" },
  });
  expect(submitted).toHaveLength(2);
});

/** One attempt in the guest's own words, as the client sends it. */
const attempt = () =>
  visitorRequest(
    SCOPE as never,
    {
      version: 1,
      ...SCOPE,
      worldMembershipId: "membership-one",
      personaId: "persona-one",
      routingEpoch: "1",
      authorityEpoch: "1",
      partitionRevision: "1",
    } as never,
    { kind: "referee", action: WORDS },
  ).body;

it("makes a sound at a resident once, whether or not they can take a turn when it is asked again", async () => {
  const action = { kind: "sing", at: { kind: "character", characterId: KEEPER } };
  const { post, submitted, resident } = guest({
    chosen: {
      act: { kind: "sing", at: KEEPER },
      says: "sing aloud toward Keeper",
      type: "visitor.sound",
      payload: { schemaVersion: 1, action },
      resident: { id: KEEPER, name: "Keeper" },
    },
  });
  const body = attempt();
  const sounds = () => submitted.filter(({ command }) => command.type === "visitor.sound").length;
  for (const mode of [undefined, undefined, "cognitive", undefined]) {
    if (mode === undefined) delete resident.conversationMode;
    else resident.conversationMode = mode;
    const answered = await post("/v1/runtime/commands", body);
    expect(answered.status).toBe(200);
    expect(JSON.stringify(answered.body).includes(PLAIN)).toBe(mode !== undefined);
    expect(sounds()).toBe(1);
  }
});

it("binds an act chosen from a guest's words to the room they were said in and the invitations it rewrites", async () => {
  const text = { schemaVersion: 1, text: WORDS };
  const invited = { spaceId: "room-built", personaIds: ["persona-two"] };
  const access = { kind: "access", spaceId: "room-built", entry: "invited", admit: [] };
  for (const [offer, type] of [
    [{ type: "visitor.move", payload: { schemaVersion: 1, exit: "north" } }, "visitor.move"],
    [{ type: "visitor.say", payload: text }, "visitor.say"],
    [
      { type: "visitor.commons", payload: { schemaVersion: 1, action: access }, invited },
      "visitor.commons",
    ],
    [
      { type: "visitor.say", payload: text, resident: { id: KEEPER, name: "Keeper" } },
      "visitor.say",
    ],
  ] as const) {
    const { post, submitted } = guest({
      chosen: { act: { kind: "chosen" }, says: "do", ...offer },
    });
    expect(await post("/v1/runtime/commands", attempt())).toMatchObject({ status: 200 });
    expect(submitted.slice(0, 2)).toMatchObject([
      { command: { type: "visitor.referee" } },
      { command: { type }, visitorSpaceId: "room-said-in" },
    ]);
    expect(submitted[1]!.visitorInvited).toEqual("invited" in offer ? offer.invited : undefined);
  }
});

it("answers a guest who comes back into play, and never tells them who goes after them", async () => {
  const events = [
    { type: "visitor.standing", payload: { returned: true } },
    { type: "visitor.speech", payload: { witnesses: [KEEPER] } },
    { type: "pursuit.found", payload: { kernelEvent: {} } },
  ];
  const { post, say } = guest({
    events,
    chosen: {
      act: { kind: "chosen" },
      says: "do",
      type: "visitor.move",
      payload: { schemaVersion: 1, exit: "north" },
    },
  });
  expect((await say()).body).toMatchObject({ reply: { text: PLAIN } });
  const moved = await post("/v1/runtime/commands", attempt());
  expect(moved.status).toBe(200);
  expect(JSON.stringify(moved.body)).toContain("visitor.speech");
  expect(JSON.stringify(moved.body)).not.toContain("pursuit");
});
