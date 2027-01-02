import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { decodeConversationTranscript, decodeSayReceipt, decodeTalkReceipt } from "../src/index.js";

interface Schema {
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly properties?: Record<string, Schema>;
  readonly items?: Schema;
}

const keys = (value: object | undefined) => Object.keys(value ?? {}).sort();

it("publishes the Say receipt's optional audience in the OpenAPI schema, key for key", async () => {
  const openapi = JSON.parse(
    await readFile(
      new URL("../../../docs/protocols/conversations.openapi.json", import.meta.url),
      "utf8",
    ),
  ) as { components: { schemas: Record<string, Schema> } };
  const schema = openapi.components.schemas.SayReceipt!;
  const audienceSchema = schema.properties?.audience;
  const observerSchema = audienceSchema?.properties?.observers?.items;

  // A receipt with an audience, as `/v1/runtime/say` answers, through its own decoder.
  const receipt = decodeSayReceipt({
    type: "public_say",
    referral: { text: "Help", resource: "Resource" },
    speech: {
      type: "public_speech",
      messageId: "say-1",
      scope: {
        tenantId: "tenant-1",
        worldId: "world-1",
        timelineId: "timeline-1",
        spaceId: "space-1",
      },
      speakerId: "fixture.cedar",
      text: "hello",
      sentAt: "2026-11-18T00:00:00.000Z",
    },
    attribution: { principalId: "principal-1", personaId: null },
    audience: {
      resolverVersion: "clockgrove-audience-resolver@3",
      observers: [
        {
          observerId: "fixture.fox",
          reason: "space-contents",
          detailLevel: "full",
        },
      ],
    },
  });

  // The schema closes each object and declares exactly the keys the receipt carries.
  expect(schema.additionalProperties).toBe(false);
  expect(keys(schema.properties)).toEqual(keys(receipt));
  expect(schema.required).not.toContain("audience");
  expect(schema.required).not.toContain("referral");
  expect(keys(schema.properties?.referral?.properties)).toEqual(keys(receipt.referral));
  expect(audienceSchema?.additionalProperties).toBe(false);
  expect(keys(audienceSchema?.properties)).toEqual(keys(receipt.audience));
  expect([...(audienceSchema?.required ?? [])].sort()).toEqual(keys(receipt.audience));
  expect(observerSchema?.additionalProperties).toBe(false);
  expect(keys(observerSchema?.properties)).toEqual(keys(receipt.audience?.observers[0]));
  expect([...(observerSchema?.required ?? [])].sort()).toEqual(
    keys(receipt.audience?.observers[0]),
  );
});

function talkExamples() {
  const scope = { tenantId: "tenant", worldId: "world", timelineId: "timeline", spaceId: "space" };
  const createdAt = "2026-12-10T00:00:00.000Z";
  const sessionId = "session";
  const session = {
    sessionId,
    scope,
    actorId: "cedar",
    participants: [{ principalId: "principal", personaId: "persona" }],
    channel: "browser",
    privacyClass: "conversation",
    voiceMode: "interpreted",
    disclosure: "Narrated interpretation of modeled state; the object is not sentient",
    title: "",
    state: "active",
    messageCount: 2,
    createdAt,
    updatedAt: createdAt,
  };
  const message = {
    sessionId,
    sequence: 1,
    messageId: "input",
    role: "caretaker",
    authorId: "persona",
    voiceMode: null,
    text: "Hello",
    createdAt,
  };
  const actor = {
    sessionId,
    sequence: 2,
    messageId: "input:reply",
    role: "actor",
    authorId: "cedar",
    voiceMode: "interpreted",
    text: "Branches stir.",
    createdAt,
  };
  const grounding = {
    mode: "interpreted",
    groundedRevision: "7",
    uncertainty: "none",
    sessionScope: { scope, sessionId },
    citations: [{ kind: "journal_event", eventId: "event", privacyClass: "public_scene" }],
  };
  const reply = { ...actor, grounding };
  const turn = {
    sessionId,
    turn: 1,
    inputSequence: 1,
    outputSequence: 2,
    model: "scripted-fixture-v1",
    state: "completed",
    createdAt,
  };
  const receipt = { type: "private_caretaker_talk", session, message, reply, turn };
  const page = { session, messages: [message, reply], turns: [turn], nextAfterSequence: null };
  const empty = {
    ...page,
    messages: [],
    turns: [],
    session: {
      ...session,
      voiceMode: "canonical",
      disclosure: "Authorized explanation from world evidence",
      messageCount: 0,
    },
  };
  const cognitiveReply = {
    ...actor,
    voiceMode: "cognitive",
    grounding: {
      ...grounding,
      mode: "cognitive",
      citations: [{ kind: "journal_event", eventId: "event", privacyClass: "private_cognition" }],
    },
  };
  const cognitiveSession = {
    ...session,
    voiceMode: "cognitive",
    disclosure: "Actor's subjective communication",
  };
  const canonical = { ...actor, voiceMode: "canonical" };
  return {
    receipt,
    page,
    empty,
    cognitiveReceipt: { ...receipt, session: cognitiveSession, reply: cognitiveReply },
    cognitivePage: { ...page, session: cognitiveSession, messages: [message, cognitiveReply] },
    invalidPages: [actor, canonical, cognitiveReply, { ...message, grounding }].map((item) => ({
      ...page,
      messages: [item],
    })),
    invalidReceipts: [message, canonical, cognitiveReply].map((item) => ({
      ...receipt,
      reply: item,
    })),
  };
}

it("requires grounded character replies in Talk and transcript decoders", () => {
  const { receipt, page, empty, invalidPages, invalidReceipts } = talkExamples();
  expect(decodeTalkReceipt(receipt).reply.grounding?.groundedRevision).toBe(7n);
  expect(decodeConversationTranscript(page).messages).toHaveLength(2);
  expect(decodeConversationTranscript(empty).messages).toEqual([]);
  for (const invalid of invalidPages) expect(() => decodeConversationTranscript(invalid)).toThrow();
  for (const invalid of invalidReceipts) expect(() => decodeTalkReceipt(invalid)).toThrow();
});

it("rejects grounding outside the opening scope in Talk and transcripts", () => {
  const { receipt, page } = talkExamples();
  const { grounding } = receipt.reply;
  const { sessionScope } = grounding;
  for (const key of ["tenantId", "worldId", "timelineId", "spaceId"]) {
    const scope = { ...sessionScope.scope, [key]: "elsewhere" };
    const reply = {
      ...receipt.reply,
      grounding: { ...grounding, sessionScope: { ...sessionScope, scope } },
    };
    const path = `grounding.sessionScope.scope.${key}`;
    expect(() => decodeTalkReceipt({ ...receipt, reply })).toThrow(path);
    expect(() => decodeConversationTranscript({ ...page, messages: [reply] })).toThrow(path);
  }
});

it("publishes grounded character replies in Talk and transcripts in OpenAPI", async () => {
  const { Ajv2020 } = await import("ajv/dist/2020.js");
  const { components } = JSON.parse(
    await readFile(
      new URL("../../../docs/protocols/conversations.openapi.json", import.meta.url),
      "utf8",
    ),
  );
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const talk = ajv.compile({ components, $ref: "#/components/schemas/TalkReceipt" });
  const transcript = ajv.compile({
    components,
    $ref: "#/components/schemas/ConversationTranscript",
  });
  const { receipt, page, empty, invalidPages, invalidReceipts, cognitiveReceipt, cognitivePage } =
    talkExamples();
  expect(talk(cognitiveReceipt)).toBe(true);
  expect(transcript(cognitivePage)).toBe(true);
  expect(talk(receipt)).toBe(true);
  expect(transcript(page)).toBe(true);
  expect(transcript(empty)).toBe(true);
  for (const invalid of invalidPages) expect(transcript(invalid)).toBe(false);
  for (const invalid of invalidReceipts) expect(talk(invalid)).toBe(false);
  const withSource = (how: object) => {
    const source = {
      claim: "Tansy watered the bed.",
      words: "Wren told me",
      how,
      record: { kind: "belief", id: "watered", revision: 2 },
    };
    const grounding = { ...receipt.reply.grounding, sources: [source] };
    return { ...receipt, reply: { ...receipt.reply, grounding } };
  };
  const told = withSource({ way: "told", tellerId: "wren" });
  expect(talk(told)).toBe(true);
  expect(decodeTalkReceipt(told).reply.grounding?.sources).toHaveLength(1);
  const unnamed = withSource({ way: "told" });
  expect(talk(unnamed)).toBe(false);
  expect(() => decodeTalkReceipt(unnamed)).toThrow();
});
