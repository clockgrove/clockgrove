// Issue 1889: heard text waits for the personal-details judge at the runtime's doors; text only its
// sender sees does not. Through the runtime's HTTP surface with a scripted judge.

import { AuthorizationRefusedError, type ShadowDecider } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { sharedPlay } from "../src/guest-tools/shared-play.js";
import { moderationShadowPolicy } from "../src/moderation-shadow.js";
import type { PersonalDetailsPort } from "../src/personal-details.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { authenticationFixture } from "./auth-fixture.js";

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
) {
  const fixture = authenticationFixture(undefined, role);
  fixture.setWorldGrants([decodeOpaqueId("runtime:world-observe", "GrantRef")]);
  fixture.setPrivacyCeiling({ version: 1, allowedCategories: ["public_scene", "conversation"] });
  const pick = port.pick ?? scripted;
  const worker = new RuntimeWorker(fixture.authenticator, {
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
      decider: () => ({ pick }),
      policy: moderationShadowPolicy(JSON.stringify({ modelAlias: "judge", model: "test/judge" })),
      optOut: false,
      secret: TICKET_KEY,
      ...port,
    },
  });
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
  return { send, say, fixture };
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

    // Talk waits too; a new chat's title, which only its sender sees, does not.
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

  it("keeps the judging of a sender-only title alive past the response", async () => {
    const retained: Promise<unknown>[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const door = runtime("observer", { retain: (work) => retained.push(work) });
    await door.send("/v1/runtime/conversations/title", { sessionId: "s-1", title: PHONE });
    expect(retained).toHaveLength(1);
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
    // The moderation judge's five questions, then only the always-refused kinds.
    expect(asked.map((keys) => keys.slice(5))).toEqual([["password", "government_id"]]);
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

  it("a guest's command held after an attempt that may have committed stays pending, never refused", async () => {
    const answers = [
      { status: 503, body: { error: "owner_mailbox_timeout" } },
      { status: 503, body: UNAVAILABLE },
    ];
    const headers: (string | null)[] = [];
    const play = sharedPlay(
      {
        retrySecret: "a-test-retry-key",
        games: async () => Response.json({ scope: SCOPE }),
        runtime: async (request) => {
          const path = new URL(request.url).pathname;
          if (path === "/v1/runtime/commands") {
            headers.push(request.headers.get("x-clockgrove-personal-details"));
            const answer = answers.shift() ?? { status: 503, body: UNAVAILABLE };
            return Response.json(answer.body, { status: answer.status });
          }
          if (path === "/v1/runtime/visitors/context")
            return Response.json({
              personaId: "persona-1",
              worldMembershipId: "membership-1",
              routingEpoch: "1",
              authorityEpoch: "1",
              partitionRevision: "1",
            });
          if (path === "/v1/runtime/visitors/look")
            return Response.json({ spaceId: "space-runtime", name: "The Hall", exits: [] });
          return Response.json({ perceived: [], speech: [] });
        },
      },
      "http://guest.test",
      0,
    );
    const { outcome } = (await play.act("guest-token", "say", { text: HELLO }, "a.ticket")) as {
      outcome: Record<string, unknown>;
    };
    expect(outcome).toEqual({
      status: "pending",
      code: "action-unknown",
      reason:
        "The world has not answered whether this happened, and this text is not kept for a retry. Look before trying again; repeating the action could do it twice.",
    });
    expect(headers).toEqual(["a.ticket", "a.ticket", "a.ticket"]);
  });
});
