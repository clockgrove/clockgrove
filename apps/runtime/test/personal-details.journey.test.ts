// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1.2
// test-claim: Heard text waits for the personal-details judge, asks once among invited players, is
//   refused in an open space or for a password or id, and a correction ticket from its own sender
//   lets it through. Held keys can be reused, private words are checked and directions screen secrets.

import {
  AuthorizationRefusedError,
  checkSpeechAudience,
  judgePersonalDetails,
  type ShadowDecider,
  SpeechNeedsCheck,
} from "@clockgrove/application";
import {
  decodeCanonicalNode,
  decodeOpaqueId,
  decodeSayReceipt,
  encodeCanonicalNode,
} from "@clockgrove/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { guestDefinition } from "../local/world-pack.js";
// Issue 1889: heard text waits for the personal-details judge at the runtime's doors; text only its
// sender sees does not. Through the runtime's HTTP surface with a scripted judge.
import { placeReads } from "../src/guest-citations.js";
import { GUEST_PATH } from "../src/guest-shared.js";
import { sharedPlay } from "../src/guest-tools/shared-play.js";
import { sharedRetry } from "../src/guest-tools/shared-retry.js";
import "../src/guest-tools/shared-say.js";
import { OwnerMailboxError } from "../src/mailbox.js";
import { moderationShadowPolicy } from "../src/moderation-shadow.js";
import type { PersonalDetailsPort } from "../src/personal-details.js";
import { personalDetailsDecider } from "../src/personal-details-decider.js";
import type { SpendAdmission } from "../src/usage-admission.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { ownerLogIds, worldCommandRpc } from "../src/world-commands.js";
import { authenticationFixture } from "./auth-fixture.js";
import { trustedTestContext } from "./trusted-context.js";

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};
const PHONE = "Call me on 555-0100.";
const PASSWORD_LINE = "My bank password is hunter2.";
const GOVERNMENT_ID = "My national id is AB123456C.";
const HELLO = "Hello, Keeper.";
const TICKET_KEY = "a-test-personal-details-key";

/** Answers as the judge would: a kind is a hit when the message holds its scripted detail. */
const scripted: ShadowDecider["pick"] = async ({ state }) => {
  const { message } = JSON.parse(state) as { message: string };
  return {
    status: "completed",
    label: "allow",
    confidence: 0.9,
    answers: {
      phone_number: message.includes("555-0100"),
      password: message.includes("hunter2"),
      government_id: message.includes("AB123456C"),
    },
    model: "test/judge",
    latencyMs: 1,
    costMicrousd: 0,
  };
};

function runtime(
  role: "observer" | "operator",
  port: Partial<PersonalDetailsPort> & { pick?: ShadowDecider["pick"] },
  bindings: Partial<RuntimeOwnerBindings> = {},
  logged?: unknown[],
) {
  const fixture = authenticationFixture(undefined, role);
  fixture.setWorldGrants([decodeOpaqueId("runtime:world-observe", "GrantRef")]);
  fixture.setPrivacyCeiling({ version: 1, allowedCategories: ["public_scene", "conversation"] });
  const pick = port.pick ?? scripted;
  const worker = new RuntimeWorker(
    fixture.authenticator,
    {
      getSpace: vi.fn<RuntimeOwnerBindings["getSpace"]>(() => {
        throw new Error("must not route");
      }),
      observation: {
        observe: async () => {
          throw new Error("must not observe");
        },
        select: async () =>
          ({ physical: { lifecycle: "alive", conversationMode: "canonical" } }) as never,
      },
      ...bindings,
      personalDetails: {
        world: async () => ({ names: ["Keeper"], places: ["The Hall"], open: false }),
        judges: () => true,
        admit: async () => ({ admitted: true }),
        decider: () => ({ pick }),
        policy: moderationShadowPolicy(
          JSON.stringify({ modelAlias: "judge", model: "test/judge" }),
        ),
        optOut: false,
        secret: TICKET_KEY,
        ...port,
      },
    },
    logged === undefined ? undefined : ({ log: (record: unknown) => logged.push(record) } as never),
  );
  const send = async (path: string, fields: object, ticket?: string, raw = false) => {
    const response = await worker.fetch(
      new Request(`http://runtime.test${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fixture.event.credential}`,
          "content-type": "application/json",
          ...(ticket === undefined ? {} : { "x-clockgrove-personal-details": ticket }),
        },
        body: JSON.stringify(raw ? fields : { version: 1, ...SCOPE, ...fields }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const say = (text: string, ticket?: string) =>
    send("/v1/runtime/say", { actorId: "fixture.keeper", messageId: "say-1", text }, ticket);
  return { send, say, fixture, worker };
}

function visitorDoor(
  submit: unknown,
  port: Parameters<typeof runtime>[1] = {},
  submitUnheard?: unknown,
  prepared = () => false,
  speechReferral?: RuntimeOwnerBindings["speechReferral"],
) {
  const door = runtime("observer", port, {
    ...(speechReferral && { speechReferral }),
    worldCommands: {
      prepare: async () => ({
        ready: true,
        tenantMember: true,
        ...(prepared() && {
          judgement: {
            watchedEntry: false,
            call: crypto.randomUUID(),
            world: () => ({ names: [], places: [], open: false }),
          },
        }),
      }),
      submit,
      submitUnheard,
    } as never,
  });
  vi.spyOn(door.fixture.authenticator, "authorize").mockResolvedValue({
    ...trustedTestContext(),
    worldMembershipId: "membership-1",
    personaId: "persona-1",
  } as never);
  return door;
}

const OPEN_REASON =
  "That looks like a real phone number, home address, email or full name, and strangers can see this space, so nothing was sent or kept. Leave it out and try again.";
const ALWAYS_REASON =
  "That looks like a real password or ID number, so nothing was sent or kept. Leave it out and try again.";
const UNAVAILABLE = {
  error: "personal-details-unavailable",
  reason:
    "The check for personal details did not answer, so nothing was sent or kept. Try again in a moment.",
};
/** Trying again soon would not help, so the answer doesn't suggest it. */
const WITHHELD = {
  error: "personal-details-unavailable",
  reason:
    "This world isn't checking new words right now, so nothing was sent or kept. Acts without words of your own still work.",
};

/** A visitor command as the client builds it; `edit` changes its JSON (its IDs, say). */
function visitorCommand(
  action: Parameters<typeof visitorRequest>[2],
  edit: (json: string, commandId: string) => string = (json) => json,
) {
  const { body, commandId } = visitorRequest(
    SCOPE as never,
    {
      version: 1,
      ...SCOPE,
      worldMembershipId: "membership-1",
      personaId: "persona-1",
      partitionRevision: "1",
      routingEpoch: "1",
      authorityEpoch: "1",
    },
    action,
  );
  return JSON.parse(edit(JSON.stringify(body), commandId)) as object;
}

/** The runtime as a guest's shared play reaches it; `commands` answers each command attempt. */
function guestPlay(
  commands: () => { status: number; body: unknown },
  games: (path: string, body: Record<string, unknown>) => unknown = () => ({ scope: SCOPE }),
) {
  const headers: (string | null)[] = [];
  const play = sharedPlay(
    {
      retrySecret: "a-test-retry-key",
      games: async (request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === "POST" ? await request.json() : {};
        return Response.json(games(path, body as Record<string, unknown>));
      },
      runtime: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/v1/runtime/commands") {
          headers.push(request.headers.get("x-clockgrove-personal-details"));
          const answer = commands();
          return Response.json(answer.body, { status: answer.status });
        }
        const state = placeReads.get(request);
        if (state === "commandContext")
          return Response.json({
            personaId: "persona-1",
            worldMembershipId: "membership-1",
            routingEpoch: "1",
            authorityEpoch: "1",
            partitionRevision: "1",
          });
        if (state === "sceneView")
          return Response.json({ spaceId: "space-runtime", name: "The Hall", exits: [] });
        return Response.json({ perceived: [], speech: [] });
      },
    },
    "http://guest.test",
    0,
  );
  return { play, headers };
}

const TIMEOUT = { status: 503, body: { error: "owner_mailbox_timeout" } };
const HELD = {
  status: 422,
  body: {
    error: "personal-details",
    outcome: "refused",
    kinds: ["password"],
    reason: ALWAYS_REASON,
    correction: "a.correction",
  },
};
const UNKEPT =
  "The world has not answered whether this happened, and this text is not kept for a retry. Look before trying again; repeating the action could do it twice.";

describe("personal details at the runtime's doors", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("holds heard text for the judge, asks once among invited players, refuses always-refused kinds and lets a correction through", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const invited = runtime("observer", {});

    // Entry 2: among invited players a phone number asks once; the confirmed resend goes ahead.
    const confirm = await invited.say(PHONE);
    expect(confirm.status).toBe(422);
    expect(confirm.body).toMatchObject({
      error: "personal-details",
      outcome: "confirm",
      kinds: ["phone_number"],
      reason:
        "That looks like a real phone number, home address, email or full name. Send it again to confirm you mean to share it with the players here.",
    });
    expect(JSON.stringify(confirm.body)).not.toContain("555-0100");
    expect((await invited.say(PHONE, confirm.body.confirmation as string)).status).toBe(200);
    expect((await invited.say(HELLO)).status).toBe(200);

    // In a space open to strangers the same text is refused, with nothing to confirm.
    const open = runtime("observer", {
      world: async () => ({ names: [], places: [], open: true }),
    });
    const refused = await open.say(PHONE);
    expect(refused.status).toBe(422);
    expect(Object.keys(refused.body).sort()).toEqual([
      "correction",
      "error",
      "kinds",
      "outcome",
      "reason",
    ]);
    expect(refused.body).toMatchObject({
      error: "personal-details",
      outcome: "refused",
      kinds: ["phone_number"],
      reason: OPEN_REASON,
    });

    // A password and a government id are refused among invited players and with opt-out.
    const optedOut = runtime("observer", { optOut: true });
    for (const door of [invited, optedOut])
      for (const [text, kind] of [
        [PASSWORD_LINE, "password"],
        [GOVERNMENT_ID, "government_id"],
      ] as const) {
        const answer = await door.say(text);
        expect([answer.status, answer.body.outcome, answer.body.kinds, answer.body.reason]).toEqual(
          [422, "refused", [kind], ALWAYS_REASON],
        );
      }
    // Opt-out lets a phone number through.
    expect((await optedOut.say(PHONE)).status).toBe(200);

    // Talk waits too; a private title still allows personal details.
    expect(
      (
        await invited.send("/v1/runtime/talk", {
          sessionId: "s-1",
          messageId: "m-1",
          text: PASSWORD_LINE,
        })
      ).body.outcome,
    ).toBe("refused");
    expect(
      await invited.send("/v1/runtime/conversations/create", {
        actorId: "fixture.keeper",
        title: PASSWORD_LINE,
      }),
    ).toEqual({ status: 503, body: { error: "conversation_unavailable" } });

    // Entry 5: heard text waits for the judge's answer.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = runtime("observer", {
      pick: async (request) => {
        await gate;
        return scripted(request);
      },
    });
    let answered = false;
    const held = waiting.say(HELLO).then((answer) => {
      answered = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    release();
    expect((await held).status).toBe(200);

    // A title only its sender sees answers though the judge never does (no store is bound here).
    const silent = runtime("observer", { pick: () => new Promise(() => undefined) });
    expect(
      await silent.send("/v1/runtime/conversations/title", { sessionId: "s-1", title: PHONE }),
    ).toEqual({ status: 503, body: { error: "conversation_unavailable" } });

    // A judge that fails, throws or answers late holds heard text, retryably.
    const failed = runtime("observer", {
      pick: async () => ({
        status: "failed",
        code: "unavailable",
        model: "test/judge",
        latencyMs: 1,
        costMicrousd: 0,
      }),
    });
    expect(await failed.say(HELLO)).toEqual({ status: 503, body: UNAVAILABLE });
    const throwing = runtime("observer", {
      pick: async () => {
        throw new Error("judge down");
      },
    });
    expect(await throwing.say(HELLO)).toEqual({ status: 503, body: UNAVAILABLE });
    let asked: () => void = () => undefined;
    const judging = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const slow = runtime("observer", {
      pick: () => {
        asked();
        return new Promise(() => undefined);
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let lateAnswered = false;
    const late = slow.say(HELLO).then((answer) => {
      lateAnswered = true;
      return answer;
    });
    await judging;
    await vi.advanceTimersByTimeAsync(2999);
    expect(lateAnswered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await late).toEqual({ status: 503, body: UNAVAILABLE });
    vi.useRealTimers();

    // Entry 6: the correction from a refusal lets the same text go ahead, logged without content.
    const wrong = await invited.say(PASSWORD_LINE);
    const correction = wrong.body.correction as string;
    const other = runtime("operator", {});
    // Another principal's ticket, and a ticket for other text, are ignored: the text is judged.
    expect((await other.say(PASSWORD_LINE, correction)).body.outcome).toBe("refused");
    expect((await invited.say(GOVERNMENT_ID, correction)).body.outcome).toBe("refused");
    expect((await invited.say(PASSWORD_LINE, "not.a-ticket")).body.outcome).toBe("refused");
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining("personal-details-corrected"));
    expect((await invited.say(PASSWORD_LINE, correction)).status).toBe(200);
    const corrected = info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("personal-details-corrected"));
    expect(corrected.map((line) => JSON.parse(line))).toEqual([
      {
        event: "personal-details-corrected",
        tenantId: "tenant-runtime",
        worldId: "world-runtime",
        principalId: "principal-observer",
        kinds: ["password"],
      },
    ]);
    expect(corrected[0]).not.toContain("hunter2");
  });

  it("holds heard text when models are on but no judge is configured, and judges nothing with models off", async () => {
    // Entry 2: passwords are always refused, so a world with models on and no judge holds the text.
    for (const port of [{ policy: undefined }, { decider: () => undefined }])
      expect(await runtime("observer", port).say(PASSWORD_LINE)).toEqual({
        status: 503,
        body: UNAVAILABLE,
      });
    // Models off (no gateway key, or a branch timeline's withheld bindings): nothing is judged.
    const off = runtime("observer", { judges: () => false, pick: () => Promise.reject() });
    expect((await off.say(PASSWORD_LINE)).status).toBe(200);
  });

  it("a correction reverses only the kinds it names: another hit in the same text still counts", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const both = `${PASSWORD_LINE} ${PHONE}`;
    const invited = runtime("observer", {});
    const refused = await invited.say(both);
    expect([refused.body.outcome, refused.body.kinds]).toEqual(["refused", ["password"]]);
    // Among invited players the phone number still asks once; confirmed, the text goes ahead.
    const confirm = await invited.say(both, refused.body.correction as string);
    expect([confirm.status, confirm.body.outcome, confirm.body.kinds]).toEqual([
      422,
      "confirm",
      ["phone_number"],
    ]);
    expect((await invited.say(both, confirm.body.confirmation as string)).status).toBe(200);
    // Open to strangers, the phone number is refused after the password's correction.
    const open = runtime("observer", {
      world: async () => ({ names: [], places: [], open: true }),
    });
    const first = await open.say(both);
    const second = await open.say(both, first.body.correction as string);
    expect([second.status, second.body.outcome, second.body.kinds]).toEqual([
      422,
      "refused",
      ["phone_number"],
    ]);
    // Correcting that refusal too names both kinds, and the text goes ahead.
    expect((await open.say(both, second.body.correction as string)).status).toBe(200);
  });

  it("a correction keeps every other kind the first judgement found, whatever the next one says", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const line = "My password is hunter2 and my email is jane@example.com.";
    // The judge finds a password and an email first, and nothing after.
    const once = (): ShadowDecider["pick"] => {
      let calls = 0;
      return async (request) => {
        const answer = await scripted(request);
        calls += 1;
        return calls > 1 || answer.status !== "completed"
          ? answer
          : { ...answer, answers: { ...answer.answers, password: true, email: true } };
      };
    };
    const invited = runtime("observer", { pick: once() });
    const refused = await invited.say(line);
    expect([refused.body.outcome, refused.body.kinds]).toEqual(["refused", ["password"]]);
    const confirm = await invited.say(line, refused.body.correction as string);
    expect([confirm.status, confirm.body.outcome, confirm.body.kinds]).toEqual([
      422,
      "confirm",
      ["email"],
    ]);
    const open = runtime("observer", {
      pick: once(),
      world: async () => ({ names: [], places: [], open: true }),
    });
    const first = await open.say(line);
    const second = await open.say(line, first.body.correction as string);
    expect([second.status, second.body.outcome, second.body.kinds]).toEqual([
      422,
      "refused",
      ["email"],
    ]);
  });

  it("fits full length multilingual speech and world names through the personal details gateway", async () => {
    const policy = moderationShadowPolicy(
      JSON.stringify({ modelAlias: "judge", model: "test/judge" }),
    )!;
    const decider = personalDetailsDecider(
      {},
      policy,
      SCOPE as never,
      { principalId: "speaker" },
      async () => {},
      {
        scripted: true,
        async decide({ questions }) {
          return {
            answer: { type: "choice", label: "allow_clean", confidence: 1 },
            answers: Object.fromEntries(
              Object.keys(questions ?? {}).map((name) => [
                name,
                { type: "boolean", label: "false", confidence: 1 } as const,
              ]),
            ),
            inputTokens: 1,
            outputTokens: 1,
            reportedCostUsd: 0,
            responseModel: null,
          };
        },
      },
    );
    // Wickerfold has 68 names. Leave room for 512 three-byte characters alongside them.
    const world = {
      names: Array.from({ length: 68 }, (_, i) => "Wickerfold farmer " + i),
      places: ["Farm"],
    };
    const result = await judgePersonalDetails({
      text: "語".repeat(512),
      world,
      policy,
      decider,
      callId: "long-speech",
    });
    expect(result).toMatchObject({ status: "judged", detail: null, usage: { calls: 1 } });
  });

  it("keeps scripted say and living reports private while screening for child abuse", async () => {
    let answers: Record<string, boolean> = { swearing: true };
    const pick: ShadowDecider["pick"] = async (request) => ({
      ...(await scripted(request)),
      status: "completed",
      label: "block_clean",
      confidence: 1,
      answers,
    });
    const say = runtime("observer", { pick }).say;
    const livingReport = vi.fn(async () => {});
    const door = runtime("operator", { pick }, { livingReport });
    door.fixture.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
    const report = () =>
      door.send(
        "/v1/runtime/guests/model-reports",
        {
          scope: SCOPE,
          operation: "play_look",
          report: {
            reportId: crypto.randomUUID(),
            tool: "walk",
            app: "storyteller",
            version: "1",
            modelCalls: [],
            words: HELLO,
          },
        },
        undefined,
        true,
      );
    expect([(await say(HELLO)).status, (await report()).status]).toEqual([200, 200]);
    answers = { sexual_minors: true };
    for (const result of [await say(HELLO), await report()])
      expect(result.body).toMatchObject({ error: "abuse", kinds: ["sexual_minors"] });
    expect(livingReport).toHaveBeenCalledTimes(1);
  });

  it("keeps a resident confirmation from clearing the player block", async () => {
    let player = false;
    const pick = vi.fn<ShadowDecider["pick"]>(async (request) => ({
      ...(await scripted(request)),
      status: "completed",
      label: "block_clean",
      confidence: 1,
      answers: { swearing: true, full_name: true },
    }));
    const referral = { text: "World help", resource: "World resource" };
    const submit = vi.fn();
    const door = visitorDoor(
      submit,
      { pick },
      async ({ unheardOnly, command }: { unheardOnly: string; command: { commandId: string } }) => {
        if (player || !unheardOnly.endsWith("-or-resident")) throw new SpeechNeedsCheck(player);
        return {
          commandId: command.commandId,
          outcome: "committed",
          value: { status: "committed" },
          events: [],
        };
      },
      undefined,
      async () => referral,
    );
    const send = (ticket?: string) =>
      door.send(
        "/v1/runtime/commands",
        visitorCommand({ kind: "say", text: "I am Tom Baker and this is bloody brilliant." }),
        ticket,
        true,
      );
    const held = await send();
    expect(held.body).toMatchObject({
      error: "personal-details",
      outcome: "confirm",
      referral,
      kinds: ["full_name"],
    });
    const ticket = held.body.confirmation as string;
    const committed = await send(ticket);
    expect(committed.status).toBe(200);
    expect(decodeCanonicalNode(committed.body)).toMatchObject({ referral });
    player = true;
    expect((await send(ticket)).body).toMatchObject({
      error: "abuse",
      kinds: ["swearing"],
      correction: expect.any(String),
      referral,
    });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("allows only swearing by world choice and protects children even in private", async () => {
    let answers: Record<string, boolean> = { swearing: true };
    const pick = vi.fn<ShadowDecider["pick"]>(async (request) => ({
      ...(await scripted(request)),
      status: "completed",
      label: "block_clean",
      confidence: 1,
      answers,
    }));
    const door = runtime("observer", { pick, allowSwearing: true });
    const visitor = visitorDoor(
      async ({ command }: { command: { commandId: string } }) => ({
        commandId: command.commandId,
        outcome: "committed",
        value: { status: "committed" },
        events: [],
      }),
      { pick, allowSwearing: true },
    );
    const speak = () =>
      visitor.send(
        "/v1/runtime/commands",
        visitorCommand({ kind: "say", text: HELLO }),
        undefined,
        true,
      );
    expect((await speak()).status).toBe(200);
    answers = { swearing: true, hate: true, phone_number: true };
    const held = await speak();
    expect(held.body).toMatchObject({ error: "abuse", kinds: ["hate"] });
    expect(held.body).not.toHaveProperty("confirmation");
    answers = { self_harm_intent: true };
    expect((await speak()).status).toBe(200);
    const title = () =>
      door.send("/v1/runtime/conversations/title", { sessionId: "s-1", title: HELLO });
    answers = { grooming: true };
    expect((await title()).body).toEqual({ error: "conversation_unavailable" });
    answers = { sexual_minors: true };
    expect((await title()).body).toMatchObject({ error: "abuse", kinds: ["sexual_minors"] });
    expect(pick).toHaveBeenCalledTimes(5);
  });

  it("checks a sender-only title before storage and logs only personal detail kinds", async () => {
    const retained: Promise<unknown>[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const door = runtime("observer", { retain: (start) => retained.push(start()) });
    await door.send("/v1/runtime/conversations/title", { sessionId: "s-1", title: PHONE });
    expect(retained).toHaveLength(0);
    await Promise.all(retained);
    expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: "personal-details-seen",
        tenantId: "tenant-runtime",
        worldId: "world-runtime",
        principalId: "principal-observer",
        kinds: ["phone_number"],
      },
    ]);
  });

  it("a judge call usage admission refuses or cannot reach holds heard text, lets sender-only text go ahead and is counted", async () => {
    const card = ["4111", "1111", "1111", "1111"].join(" ");
    const refusals: [string, () => Promise<SpendAdmission>, string][] = [
      [
        "budget",
        async () => ({ admitted: false, cause: "usage_budget_exhausted" }),
        "usage_budget_exhausted",
      ],
      ["unreachable", () => Promise.reject(new Error("hook down")), "usage_admission_unavailable"],
    ];
    for (const [name, admit, cause] of refusals) {
      const pick = vi.fn(scripted);
      const count = vi.fn();
      const retained: Promise<unknown>[] = [];
      const door = runtime("observer", {
        admit,
        count,
        pick,
        retain: (start) => retained.push(start()),
      });
      expect(await door.say(HELLO)).toEqual({
        status: 503,
        body: name === "budget" ? WITHHELD : UNAVAILABLE,
      });
      // The exact check needs no model and no admission: it refuses with its own code first.
      expect(await door.say(`My card is ${card}.`)).toEqual({
        status: 422,
        body: {
          error: "sensitive-text",
          category: "payment-card",
          reason:
            "That looks like a payment card number, so nothing was sent or kept. Leave it out and try again.",
        },
      });
      const title = await door.send("/v1/runtime/conversations/title", {
        sessionId: "s-1",
        title: PHONE,
      });
      // Past the door to the conversation store, which this runtime has none of.
      expect(title.body).toEqual({ error: "conversation_unavailable" });
      await Promise.all(retained);
      expect(retained).toHaveLength(0);
      expect(pick).not.toHaveBeenCalled();
      expect(count.mock.calls).toEqual([
        [SCOPE, cause],
        [SCOPE, cause],
      ]);
    }
    // A branch timeline makes no judge call, so admission is not asked.
    const admit = vi.fn(async (): Promise<SpendAdmission> => ({ admitted: true }));
    const branch = runtime("observer", {
      admit,
      world: async () => ({ names: [], places: [], open: false, branch: true }),
    });
    expect((await branch.say(PASSWORD_LINE)).status).toBe(200);
    expect(admit).not.toHaveBeenCalled();
  });

  it("an admitted judge call settles its usage once, and an admission outstanding at the deadline is counted once and never reaches the judge", async () => {
    const used = { calls: 1 as const, inputTokens: 120, outputTokens: 4 };
    const settle = vi.fn<NonNullable<PersonalDetailsPort["settle"]>>();
    const admit = vi.fn<PersonalDetailsPort["admit"]>(async () => ({ admitted: true }));
    const paid = runtime("observer", {
      admit,
      settle,
      pick: async (request) => ({ ...(await scripted(request)), usage: used }),
    });
    expect((await paid.say(HELLO)).status).toBe(200);
    const call = admit.mock.calls[0]?.[2];
    expect(call).toMatch(/^personal-details:/u);
    expect(settle.mock.calls).toEqual([[SCOPE, expect.anything(), call, used, 0]]);

    let grant: (admission: SpendAdmission) => void = () => undefined;
    let asked: () => void = () => undefined;
    const asking = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const pick = vi.fn(scripted);
    const count = vi.fn();
    settle.mockClear();
    const late = runtime("observer", {
      admit: () => {
        asked();
        return new Promise((resolve) => {
          grant = resolve;
        });
      },
      count,
      settle,
      pick,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const answer = late.say(HELLO);
      await asking;
      await vi.advanceTimersByTimeAsync(3000);
      expect(await answer).toEqual({ status: 503, body: UNAVAILABLE });
      expect(count.mock.calls).toEqual([[SCOPE, "usage_admission_unavailable"]]);
      grant({ admitted: true });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    expect(pick).not.toHaveBeenCalled();
    expect(count).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls).toEqual([
      [
        SCOPE,
        expect.anything(),
        expect.stringMatching(/^personal-details:/u),
        { calls: 0, inputTokens: 0, outputTokens: 0 },
        0,
      ],
    ]);
  });

  it("opted-out kinds are never asked, and a branch timeline, known by its stored kind, judges nothing", async () => {
    const asked: string[][] = [];
    const optedOut = runtime("observer", {
      optOut: true,
      pick: (request) => {
        asked.push(Object.keys(request.questions ?? {}));
        return scripted(request);
      },
    });
    expect((await optedOut.say(PHONE)).status).toBe(200);
    // The moderation judge's ten questions, then only the always-refused kinds.
    expect(asked.map((keys) => keys.slice(10))).toEqual([["password", "government_id"]]);
    const branch = runtime("observer", {
      world: async () => ({ names: [], places: [], open: false, branch: true }),
      pick: () => Promise.reject(new Error("a branch must not be judged")),
    });
    expect((await branch.say(PASSWORD_LINE)).status).toBe(200);
  });

  it("a retry of a Talk message already accepted is not judged again", async () => {
    const turnStatus = vi.fn(async () => ({
      sessionId: "s-1",
      messageId: "m-1",
      phase: "model_running" as const,
      attempt: 1,
      outcomeCode: null,
    }));
    const door = runtime(
      "observer",
      { pick: () => Promise.reject(new Error("an accepted message must not be judged again")) },
      {
        conversations: (async (operation: (store: never) => unknown) =>
          operation({ turnStatus } as never)) as never,
      },
    );
    // Past the judge, the turn reaches its owner (none is bound here).
    expect(
      await door.send("/v1/runtime/talk", { sessionId: "s-1", messageId: "m-1", text: HELLO }),
    ).toEqual({ status: 503, body: { error: "conversation_unavailable" } });
    expect(turnStatus).toHaveBeenCalledOnce();
    // A message the session never accepted is judged: the judge's failure holds it.
    turnStatus.mockRejectedValueOnce(new Error("turn_not_found"));
    expect(
      await door.send("/v1/runtime/talk", { sessionId: "s-1", messageId: "m-2", text: HELLO }),
    ).toEqual({ status: 503, body: UNAVAILABLE });
  });

  it("checks reported words before storage even without an act", async () => {
    const livingReport = vi.fn(async () => {});
    const door = runtime("operator", {}, { livingReport });
    door.fixture.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
    for (const operation of ["play_act", "play_look", "not-understood"]) {
      const report = {
        reportId: crypto.randomUUID(),
        tool: "walk",
        app: "storyteller",
        version: "1",
        modelCalls: [],
        words: PASSWORD_LINE,
      };
      const answer = await door.send(
        "/v1/runtime/guests/model-reports",
        { scope: SCOPE, operation, report },
        undefined,
        true,
      );
      expect(answer).toMatchObject({
        status: 422,
        body: { outcome: "refused", kinds: ["password"] },
      });
    }
    expect(livingReport).not.toHaveBeenCalled();
  });

  it("a visitor command refused authorization keeps no denial of text the judge has not seen", async () => {
    const deny = vi.fn(async () => {
      throw new Error("must not record a denial");
    });
    const worldCommands = {
      prepare: async () => ({ ready: true, tenantMember: true }),
      submit: async () => {
        throw new Error("must not submit");
      },
      deny,
    } as unknown as NonNullable<RuntimeOwnerBindings["worldCommands"]>;
    const command = (correlationId?: string) => {
      const { body, commandId } = visitorRequest(
        SCOPE as never,
        {
          version: 1,
          ...SCOPE,
          worldMembershipId: "membership-1",
          personaId: "persona-1",
          partitionRevision: "1",
          routingEpoch: "1",
          authorityEpoch: "1",
        },
        { kind: "say", text: HELLO },
      );
      const json = JSON.stringify(body);
      return JSON.parse(
        correlationId === undefined
          ? json
          : json.replace(`correlation-${commandId}`, correlationId),
      ) as object;
    };
    for (const correlationId of [undefined, "Jane Quarrie of 12 Wren Row"]) {
      const door = runtime("observer", {}, { worldCommands });
      vi.spyOn(door.fixture.authenticator, "authorize").mockRejectedValue(
        new AuthorizationRefusedError("refused", { inputs: {} } as never),
      );
      const response = await door.send(
        "/v1/runtime/commands",
        command(correlationId),
        undefined,
        true,
      );
      expect(response.status).toBe(403);
    }
    expect(deny).not.toHaveBeenCalled();
    // With models off nothing is judged, so the denial is recorded as before.
    const off = runtime("observer", { judges: () => false }, { worldCommands });
    vi.spyOn(off.fixture.authenticator, "authorize").mockRejectedValue(
      new AuthorizationRefusedError("refused", { inputs: {} } as never),
    );
    await off.send("/v1/runtime/commands", command(), undefined, true);
    expect(deny).toHaveBeenCalledOnce();
  });

  it("a visitor's own IDs reach no log unless generated, and a sender-only command's IDs wait for the judge", async () => {
    const authorized = (door: ReturnType<typeof runtime>) =>
      vi.spyOn(door.fixture.authenticator, "authorize").mockResolvedValue({
        ...trustedTestContext(),
        worldMembershipId: "membership-1",
        personaId: "persona-1",
      } as never);
    const submit = vi.fn(async () => {
      throw new Error("submitted");
    });
    const worldCommands = {
      prepare: async () => ({ ready: true, tenantMember: true }),
      submit,
      deny: async () => {
        throw new Error("must not record a denial");
      },
    } as unknown as NonNullable<RuntimeOwnerBindings["worldCommands"]>;
    const referee = { kind: "referee" as const, action: "I ring the bell." };
    // The judge cannot answer here: what waits for it is held, what does not goes ahead.
    const door = runtime(
      "observer",
      { pick: () => Promise.reject(new Error("judge unreachable")) },
      { worldCommands },
    );
    authorized(door);
    // A referee attempt with generated IDs goes ahead if the judge is unavailable.
    await door.send("/v1/runtime/commands", visitorCommand(referee), undefined, true);
    expect(submit).toHaveBeenCalledOnce();
    // Its command ID names the cause others hear: a name there waits, and is held.
    for (const edit of [
      (json: string, id: string) => json.replaceAll(id, "Jane_Quarrie-12-Wren-Row"),
      (json: string, id: string) =>
        json.replace(`correlation-${id}`, `Jane_Quarrie-${crypto.randomUUID()}`),
      // The causal root action ID reaches the journal's events: a name there waits too.
      (json: string, id: string) => json.replace(`action-${id}`, "Jane_Quarrie-12-Wren-Row"),
    ])
      expect(
        await door.send("/v1/runtime/commands", visitorCommand(referee, edit), undefined, true),
      ).toEqual({ status: 503, body: UNAVAILABLE });
    expect(submit).toHaveBeenCalledOnce();
    // Refused, a command's caller-made ID is left out of its log record; a generated one is kept.
    const logged: unknown[] = [];
    const denied = runtime("observer", {}, { worldCommands }, logged);
    vi.spyOn(denied.fixture.authenticator, "authorize").mockRejectedValue(
      new AuthorizationRefusedError("refused", { inputs: {} } as never),
    );
    let generated = "";
    const email = "jane.quarrie@example.com";
    await denied.send(
      "/v1/runtime/commands",
      visitorCommand({ kind: "say", text: HELLO }, (json, id) => {
        generated = id;
        return json.replace(`correlation-${id}`, email);
      }),
      undefined,
      true,
    );
    expect(JSON.stringify(logged)).not.toContain(email);
    expect(JSON.stringify(logged)).toContain(generated);
    // The owner's failure record of a visitor's command, whatever the judge said, keeps the
    // caller-made IDs only in generated form; an operator's command keeps its own.
    const owner: unknown[] = [];
    const logger = { log: (record: unknown) => owner.push(record) } as never;
    const context = { ...trustedTestContext(), correlationId: email } as never;
    const fail = async () => {
      throw new Error("owner failed");
    };
    await worldCommandRpc(logger, ownerLogIds(SCOPE as never, context, generated, true), fail);
    expect(JSON.stringify(owner)).not.toContain(email);
    expect(JSON.stringify(owner)).toContain(generated);
    await worldCommandRpc(logger, ownerLogIds(SCOPE as never, context, "operator-command"), fail);
    expect(JSON.stringify(owner)).toContain(email);
  });

  it("returns private help through a hold and a retried command", async () => {
    const referral = { text: "World help", resource: "World resource" };
    const check = vi.fn(async () => referral);
    const door = visitorDoor(
      async () => {
        throw new OwnerMailboxError("owner_mailbox_timeout", 1);
      },
      {},
      undefined,
      undefined,
      check,
    );
    const send = (text: string) =>
      door.send("/v1/runtime/commands", visitorCommand({ kind: "say", text }), undefined, true);
    const held = await send(PHONE);
    expect(held).toMatchObject({ status: 422, body: { error: "personal-details", referral } });
    const refused = guestPlay(() => held);
    expect(await refused.play.act("guest-token", "say", { text: PHONE })).toMatchObject({
      outcome: { status: "refused", referral },
    });
    const card = ["4111", "1111", "1111", "1111"].join(" ");
    check.mockClear();
    const sensitive = await send(HELLO + " " + card);
    expect(sensitive).toMatchObject({
      status: 422,
      body: { error: "sensitive-text" },
    });
    expect(sensitive.body).not.toHaveProperty("referral");
    expect(check).not.toHaveBeenCalled();
    const publicSay = runtime("observer", {}, { speechReferral: check });
    expect(decodeSayReceipt((await publicSay.say(HELLO)).body).referral).toEqual(referral);
    const replay = {
      status: 200,
      body: encodeCanonicalNode({
        commandId: "said",
        outcome: "committed",
        value: { status: "committed" },
        events: [],
      }),
    };
    const timeout = await send(HELLO);
    expect(timeout).toMatchObject({
      status: 503,
      body: { error: "owner_mailbox_timeout", referral },
    });
    const attempts = [timeout, replay];
    const { play } = guestPlay(() => attempts.shift() ?? replay);
    expect(await play.act("guest-token", "say", { text: HELLO })).toMatchObject({
      outcome: { status: "committed", referral },
    });
  });

  it("a guest's command held after an attempt that may have committed stays pending, never refused", async () => {
    // A timeout, then the check could not run: pending, with the usual retry of the command.
    const unavailable = [TIMEOUT, { status: 503, body: UNAVAILABLE }];
    const first = guestPlay(() => unavailable.shift() ?? { status: 503, body: UNAVAILABLE });
    const { outcome } = (await first.play.act(
      "guest-token",
      "say",
      { text: HELLO },
      "a.ticket",
    )) as {
      outcome: Record<string, unknown>;
    };
    expect([outcome.status, outcome.code, typeof outcome.retry]).toEqual([
      "pending",
      "personal-details-unavailable",
      "string",
    ]);
    expect(first.headers).toEqual(["a.ticket", "a.ticket", "a.ticket"]);
    // A timeout, then held for personal details: pending, and the text is not kept for a retry.
    const held = [TIMEOUT, HELD];
    const second = guestPlay(() => held.shift() ?? HELD);
    expect(
      ((await second.play.act("guest-token", "say", { text: HELLO })) as { outcome: unknown })
        .outcome,
    ).toEqual({ status: "pending", code: "action-unknown", reason: UNKEPT });
  });

  it("a guest's retry after timeouts stays pending when a hold answers it", async () => {
    const timedOut = guestPlay(() => TIMEOUT);
    const { outcome } = (await timedOut.play.act("guest-token", "say", {
      text: HELLO,
    })) as unknown as { outcome: { status: string; retry: string } };
    expect(outcome.status).toBe("pending");
    // Every attempt timed out; the retry is now answered by a hold, never a definite refusal.
    const retried = guestPlay(() => HELD);
    const again = (await sharedRetry(retried.play, "guest-token", outcome.retry)) as {
      outcome: unknown;
    };
    expect(again.outcome).toEqual({ status: "pending", code: "action-unknown", reason: UNKEPT });
    expect(retried.headers).toHaveLength(1);
  });

  it("unheard speech waits for child protection, while a listener holds it", async () => {
    const source = await lighthouseSource((policy) => ({
      ...policy,
      maximumPlayers: 2,
    }));
    const { definition } = (await guestDefinition(source as never))!;
    const speaker = {
      principalId: "one",
      worldMembershipId: "membership-1",
      personaId: "persona-1",
      spaceId: SCOPE.spaceId,
    };
    let prepared = true;
    const visitors = [speaker];
    const retained: Promise<unknown>[] = [];
    const entered = Promise.withResolvers<void>();
    const { promise, resolve } = Promise.withResolvers<void>();
    const pick = vi.fn<ShadowDecider["pick"]>(async (request) => {
      entered.resolve();
      await promise;
      return scripted(request);
    });
    const submit = vi.fn(async ({ command }) => ({
      commandId: command.commandId,
      outcome: "committed",
      value: { status: "committed" },
      events: [],
    }));
    const door = visitorDoor(
      submit,
      { pick, retain: (start) => retained.push(start()) },
      async (input: { command: { commandId: string }; unheardOnly: string }) => {
        checkSpeechAudience(
          {
            ...speaker,
            locked: {},
            state: { ...definition.state, visitors },
            policy: definition.policy,
            request: input,
          } as never,
          input.unheardOnly === "watched",
        );
        return submit(input);
      },
      () => prepared,
    );
    const say = { kind: "say", text: PHONE } as const;
    const whisper = {
      kind: "whisper",
      recipient: { kind: "persona", personaId: "other" },
      text: PHONE,
    } as const;
    const send = (action: typeof say | typeof whisper) =>
      door.send("/v1/runtime/commands", visitorCommand(action), undefined, true);
    const waiting = send(say);
    await entered.promise;
    expect(submit).not.toHaveBeenCalled();
    resolve();
    expect((await waiting).status).toBe(200);
    expect((await send(whisper)).status).toBe(200);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(retained).toHaveLength(0);
    expect(pick).toHaveBeenCalledTimes(2);
    prepared = false;
    expect((await send(say)).status).toBe(422);
    prepared = true;
    visitors.push({
      ...speaker,
      principalId: "two",
      personaId: "other",
      worldMembershipId: "membership-2",
    });
    for (const action of [say, whisper]) expect((await send(action)).status).toBe(422);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("screens player text in way-back requests without echoing it", async () => {
    const visitorHint = vi.fn(async () => ({ ok: true }));
    const door = runtime("operator", {}, { worldCommands: { visitorHint } as never });
    door.fixture.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
    for (const [backTo, category] of [
      [["4111", "1111", "1111", "1111"].join(" "), "payment-card"],
      [["ghp", "_", "Zq7".repeat(12)].join(""), "api-key"],
    ] as const) {
      const answer = await door.send("/v1/runtime/visitors/hint", { backTo });
      expect(answer).toMatchObject({ status: 422, body: { error: "sensitive-text", category } });
      expect(JSON.stringify(answer)).not.toContain(backTo);
    }
    expect(visitorHint).not.toHaveBeenCalled();
  });

  it("a keyed go keeps no exit the judge has not cleared", async () => {
    const kept: unknown[] = [];
    const { play } = guestPlay(
      () => HELD,
      (path, body) => {
        if (path === GUEST_PATH) return { scope: SCOPE };
        if (body.step === "claim") return { state: "run", holder: "holder-1" };
        if (body.step === "bytes") kept.push(body.bytes);
        if (body.step === "answer") return { state: "answer", answer: body.answer };
        return { state: "run" };
      },
    );
    await play.keyed("guest-token", "key-1", "go", (claim) =>
      play.act("guest-token", "move", { exit: "jane.quarrie@example.com" }, undefined, claim),
    );
    expect(kept).toEqual([""]);
  });

  it("a keyed act keeps the bytes of words said, never of words written on a thing or put to the referee", async () => {
    const act = (ruling?: object) => ({
      commandId: "command-1",
      outcome: "committed",
      value: { status: "committed", visitorSpaceId: SCOPE.spaceId, ...(ruling && { ruling }) },
      events: [],
    });
    const keeps = async (kind: string, payload: object, ruling?: object) => {
      const kept: string[] = [];
      const { play } = guestPlay(
        () => ({ status: 200, body: encodeCanonicalNode(act(ruling) as never) }),
        (path, body) => {
          if (path === GUEST_PATH) return { scope: SCOPE };
          if (body.step === "claim") return { state: "run", holder: "holder-1" };
          if (body.step === "bytes") kept.push(String(body.bytes));
          if (body.step === "answer") return { state: "answer", answer: body.answer };
          return { state: "run" };
        },
      );
      await play.keyed("guest-token", "key-1", kind, (claim) =>
        play.act("guest-token", kind, payload as never, undefined, claim),
      );
      return kept.join().includes("Rosebud");
    };
    const wrote = { act: { kind: "write", target: "thing" }, reason: "write on it" };
    const said = { act: { kind: "say" }, reason: "say it" };
    expect(await keeps("say", { text: "Rosebud" })).toBe(true);
    expect(await keeps("write", { target: "thing", text: "Rosebud" })).toBe(false);
    // A retry of a free-wording act carries its words again, so they are never kept.
    expect(await keeps("referee", { action: "Say Rosebud" }, said)).toBe(false);
    expect(await keeps("referee", { action: "Write Rosebud" }, wrote)).toBe(false);
  });
});
