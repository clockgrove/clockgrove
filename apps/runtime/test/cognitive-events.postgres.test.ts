import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  computePayloadHash,
  JOURNAL_EVENT_REGISTRY,
  JournalDraftRefusedError,
  VerifiedJournal,
} from "@clockgrove/application";
import type { CognitiveEventDraft } from "@clockgrove/contracts";
import { PostgreSqlCognitiveJournal, PostgreSqlJournal } from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";

import { authorization, journalRequest, openJournalDatabase, run } from "./journal-request.js";

const scope = { tenantId: "tenant-j-a", worldId: "world-j-a", timelineId: "timeline-j-a" } as never;
const actorId = "actor-cognition";
const provenance = {
  ownerActorId: actorId,
  sources: [{ kind: "event", id: "event-source", revision: 1 }],
  acquisition: "direct-perception",
  epistemic: "direct",
  policyVersion: "policy-1",
  modelVersion: "none",
};

function draft(name: string, overrides: Partial<CognitiveEventDraft> = {}, prov = provenance) {
  const payload = { perceptionId: name, provenance: prov };
  return {
    schemaVersion: 1,
    eventId: `event-${name}`,
    type: "PerceptionRecorded",
    actorId,
    simulationTime: 5n,
    privacyClass: "private_cognition",
    payloadHash: computePayloadHash(payload),
    payload,
    ...overrides,
  } as CognitiveEventDraft;
}

describe("PostgreSqlCognitiveJournal", () => {
  it("appends an actor's private events in order, refuses a bad batch whole and hides them without the class", async () => {
    const database = await openJournalDatabase(1);
    const journal = new PostgreSqlCognitiveJournal(database.clients[0]!);
    const owner = authorization("a", [
      "private_cognition",
    ]) as unknown as RuntimeAuthorizationContext;
    try {
      const appended = await journal.append(owner, scope, [draft("one"), draft("two")]);
      expect(appended).toEqual([
        { eventId: "event-one", actorId, actorSequence: 1n },
        { eventId: "event-two", actorId, actorSequence: 2n },
      ]);
      const ids = async () =>
        (await journal.readActor(owner, scope, actorId)).map((e) => e.eventId);
      expect(await ids()).toEqual(["event-one", "event-two"]);

      const { modelVersion: _omitted, ...incomplete } = provenance;
      const refusals = [
        [draft("three"), draft("public", { privacyClass: "public_scene" })],
        [draft("four"), draft("partial", {}, incomplete as typeof provenance)],
      ];
      const reasons = [];
      for (const batch of refusals) {
        const error = await journal.append(owner, scope, batch).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(JournalDraftRefusedError);
        reasons.push((error as JournalDraftRefusedError).reason);
        expect(await ids()).toEqual(["event-one", "event-two"]);
      }
      // The shared journal refuses the same mistakes by the same codes, and a valid cognitive event
      // by its route: none reaches a partition's sequence.
      const shared = new VerifiedJournal(
        new PostgreSqlJournal(database.clients[0]!),
        JOURNAL_EVENT_REGISTRY,
      );
      for (const [name, cognitive] of [
        ["public", draft("shared-public", { privacyClass: "public_scene" })],
        ["partial", draft("shared-partial", {}, incomplete as typeof provenance)],
        ["valid", draft("shared-valid")],
      ] as const) {
        const request = journalRequest("a", `cognitive-${name}`, "private_cognition", [
          "public_scene",
          "private_cognition",
        ]);
        Object.assign(request.events[0]!, {
          type: cognitive.type,
          privacyClass: cognitive.privacyClass,
          payload: cognitive.payload,
          payloadHash: cognitive.payloadHash,
        });
        const error = await run(shared as never, request).catch((e: unknown) => e);
        reasons.push((error as JournalDraftRefusedError).reason);
      }
      expect(reasons).toEqual([
        "cognitive-privacy-class",
        "cognitive-provenance-missing",
        "cognitive-privacy-class",
        "cognitive-provenance-missing",
        "cognitive-event-route",
      ]);
      expect(await database.truth("SELECT count(*) FROM clockgrove.events")).toBe("0");

      const outsider = authorization("a", [
        "public_scene",
        "conversation",
      ]) as unknown as RuntimeAuthorizationContext;
      expect(await journal.readActor(outsider, scope, actorId)).toEqual([]);
    } finally {
      await database.close();
    }
  });
});
