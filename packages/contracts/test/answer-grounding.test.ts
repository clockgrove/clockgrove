import { expect, it } from "vitest";
import { decodeAnswerGrounding, decodeConversationMessage } from "../src/client.js";

const scope = { tenantId: "tenant", worldId: "world", timelineId: "timeline", spaceId: "space" };
const event = { kind: "journal_event", eventId: "event", privacyClass: "public_scene" };
const fact = {
  kind: "state_fact",
  objectId: "cedar",
  path: "physical.label",
  revision: "7",
  privacyClass: "public_scene",
};
const envelope = {
  mode: "inspectable",
  groundedRevision: "7",
  citations: [event, fact],
  uncertainty: "none",
  sessionScope: { scope, sessionId: null },
};

it("decodes literal grounding for every mode and requires every envelope field", () => {
  for (const mode of ["inspectable", "reactive", "cognitive", "interpreted", "canonical"]) {
    expect(decodeAnswerGrounding({ ...envelope, mode })).toEqual({
      mode,
      groundedRevision: 7n,
      citations: [event, { ...fact, revision: 7n }],
      uncertainty: "none",
      sessionScope: { scope, sessionId: null },
    });
    for (const key of Object.keys(envelope)) {
      const incomplete: Record<string, unknown> = { ...envelope, mode };
      delete incomplete[key];
      expect(() => decodeAnswerGrounding(incomplete)).toThrow(
        `answerGrounding.${key}: missing field`,
      );
    }
  }
  expect(() => decodeAnswerGrounding({ ...envelope, extra: true })).toThrow("unknown field");
  expect(() => decodeAnswerGrounding({ ...envelope, groundedRevision: "07" })).toThrow();
  expect(() => decodeAnswerGrounding({ ...envelope, sessionScope: { scope } })).toThrow(
    "missing field",
  );
});

it("refuses interpreted private cognition and unsupported inspection evidence while preserving cognitive uncertainty", () => {
  const privateCitation = { ...event, privacyClass: "private_cognition" };
  expect(() =>
    decodeAnswerGrounding({ ...envelope, mode: "interpreted", citations: [privateCitation] }),
  ).toThrow("interpreted answers cannot cite private cognition");
  for (const uncertainty of ["uncertain", "unknown", "withheld"]) {
    const decoded = decodeAnswerGrounding({
      ...envelope,
      mode: "cognitive",
      citations: [privateCitation],
      uncertainty,
      sessionScope: { scope, sessionId: "session" },
    });
    expect(decoded.uncertainty).toBe(uncertainty);
    expect(decoded.sessionScope.sessionId).toBe("session");
  }
  expect(
    decodeAnswerGrounding({ ...envelope, citations: [], uncertainty: "unknown" }).citations,
  ).toEqual([]);
  for (const citation of [
    { kind: "invented_trace" },
    { ...event, eventId: "" },
    { ...fact, path: "" },
    { ...fact, privacyClass: "invented" },
  ]) {
    expect(() => decodeAnswerGrounding({ ...envelope, citations: [citation] })).toThrow();
  }
});

it("binds transcript grounding to a character voice and its message session", () => {
  const grounding = {
    ...envelope,
    mode: "interpreted",
    sessionScope: { scope, sessionId: "session" },
  };
  const message = {
    sessionId: "session",
    sequence: 2,
    messageId: "reply",
    role: "actor",
    authorId: "cedar",
    voiceMode: "interpreted",
    text: "A branch stirs.",
    createdAt: "2026-12-10T00:00:00.000Z",
    grounding,
  };
  expect(decodeConversationMessage(message).grounding).toEqual({
    ...grounding,
    groundedRevision: 7n,
    citations: [event, { ...fact, revision: 7n }],
  });
  for (const invalid of [
    { ...message, grounding: undefined },
    { ...message, voiceMode: "cognitive", grounding: undefined },
    { ...message, role: "caretaker", voiceMode: null },
    { ...message, voiceMode: "cognitive" },
    { ...message, voiceMode: "canonical", grounding: { ...grounding, mode: "canonical" } },
    { ...message, grounding: { ...grounding, sessionScope: { scope, sessionId: "other" } } },
    {
      ...message,
      grounding: { ...grounding, citations: [{ ...event, privacyClass: "private_cognition" }] },
    },
  ])
    expect(() => decodeConversationMessage(invalid)).toThrow();
});
