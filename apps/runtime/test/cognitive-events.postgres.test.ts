import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { computePayloadHash, JournalDraftRefusedError } from "@clockgrove/application";
import type { CognitiveEventDraft } from "@clockgrove/contracts";
import { PostgreSqlCognitiveJournal } from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";

import { authorization, openJournalDatabase } from "./journal-request.js";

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
      expect(reasons).toEqual(["cognitive-privacy-class", "cognitive-provenance-missing"]);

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
