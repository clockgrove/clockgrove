import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  computePayloadHash,
  EpisodeRefusedError,
  JOURNAL_EVENT_REGISTRY,
  JournalDraftRefusedError,
  VerifiedJournal,
} from "@clockgrove/application";
import type { CognitiveEventDraft } from "@clockgrove/contracts";
import { DEFAULT_RELATIONSHIP_POLICY, reviseRelationship } from "@clockgrove/kernel";
import type { CognitiveReadRange } from "@clockgrove/persistence";
import {
  PostgreSqlCognitiveJournal,
  PostgreSqlJournal,
  PostgreSqlPerceptionStore,
  RelationshipRouteError,
} from "@clockgrove/persistence";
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
  const payload = {
    perceptionId: name,
    provenance: prov,
    sourceEventId: "event-source",
    sourceEventType: "ActorMoved",
    sourceRevision: 1,
    reasonCode: "space-contents",
    detailLevel: "none",
    modality: "sight",
    resolverVersion: "clockgrove-audience-resolver@3",
  };
  return {
    schemaVersion: 2,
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
      // Each append cites a command and its allowing authority decision for this world. One decided
      // under a ceiling holding private_cognition may write cognition; one decided without may not.
      const shared = new PostgreSqlJournal(database.clients[0]!);
      const ceiling = ["public_scene", "private_cognition"] as const;
      await run(shared, journalRequest("a", "cognition-cause", "public_scene", [...ceiling]));
      await run(shared, journalRequest("a", "public-cause", "public_scene", ["public_scene"]));
      const cause = {
        commandId: "command-cognition-cause",
        authorityDecisionId: "authority-cognition-cause",
      };
      for (const refused of [
        { commandId: "command-public-cause", authorityDecisionId: "authority-public-cause" },
        { commandId: "command-cognition-cause", authorityDecisionId: "authority-unknown" },
      ]) {
        const error = await journal
          .append(owner, scope, refused, [draft("zero")])
          .catch((e: unknown) => e);
        expect((error as { code?: string }).code).toBe("42501");
      }

      const appended = await journal.append(owner, scope, cause, [draft("one"), draft("two")]);
      expect(appended).toEqual([
        { eventId: "event-one", actorId, actorSequence: 1n },
        { eventId: "event-two", actorId, actorSequence: 2n },
      ]);
      const ids = async (range: CognitiveReadRange = { limit: 2_000 }) =>
        (await journal.readActor(owner, scope, actorId, range)).map((e) => e.eventId);
      expect(await ids()).toEqual(["event-one", "event-two"]);
      // A read is bounded: a window after a sequence, at most `limit`, never over the cap.
      expect(await ids({ limit: 1 })).toEqual(["event-one"]);
      expect(await ids({ afterSequence: 1n, limit: 1 })).toEqual(["event-two"]);
      await expect(ids({ limit: 2_001 })).rejects.toBeInstanceOf(RangeError);
      expect(
        await database.truth(
          "SELECT string_agg(DISTINCT principal_id || '/' || authority_decision_id, ',') FROM clockgrove.cognitive_events",
        ),
      ).toBe("principal-j-a/authority-cognition-cause");

      // A version-2 episode is refused on this path by its route: only the perception store, which
      // validates it against the actor's perceptions, writes one.
      const episode = draft("episode", {
        type: "EpisodeRecorded",
        eventId: "event-episode",
      } as never);
      const routed = await journal.append(owner, scope, cause, [episode]).catch((e: unknown) => e);
      expect(routed).toBeInstanceOf(EpisodeRefusedError);
      expect((routed as EpisodeRefusedError).code).toBe("episode-route");
      expect(await ids()).toEqual(["event-one", "event-two"]);

      // A well-formed relationship revision has no writer yet: both writers of cognitive_events,
      // the generic append and the perception pass, refuse it by its route before any transaction.
      const relationship = reviseRelationship(
        [],
        {
          kind: "presence",
          fromActorId: actorId,
          toActorId: "actor-other",
          perceptionId: "perception-relationship",
          sourceEventId: "event-source",
          simulationTime: 5,
          sources: [{ kind: "event", id: "event-source", revision: 1 }],
        },
        "familiarity",
        DEFAULT_RELATIONSHIP_POLICY,
        { worldId: "world-j-a", timelineId: "timeline-j-a" },
      )!;
      const perceptions = new PostgreSqlPerceptionStore(database.clients[0]!);
      const partition = {
        tenantId: "tenant-j-a",
        worldId: "world-j-a",
        timelineId: "timeline-j-a",
        partitionId: "partition-j-a",
      };
      for (const write of [
        () => journal.append(owner, scope, cause, [relationship]),
        () =>
          perceptions.record(owner, partition, 0n, 1n, [
            { commandId: cause.commandId, draft: relationship },
          ]),
      ]) {
        const error = await write().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(RelationshipRouteError);
        expect((error as RelationshipRouteError).code).toBe("relationship-route");
      }
      expect(await ids()).toEqual(["event-one", "event-two"]);
      expect(await database.truth("SELECT count(*) FROM clockgrove.perception_cursors")).toBe("0");

      const { modelVersion: _omitted, ...incomplete } = provenance;
      const refusals = [
        [draft("three"), draft("public", { privacyClass: "public_scene" })],
        [draft("four"), draft("partial", {}, incomplete as typeof provenance)],
      ];
      const reasons = [];
      for (const batch of refusals) {
        const error = await journal.append(owner, scope, cause, batch).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(JournalDraftRefusedError);
        reasons.push((error as JournalDraftRefusedError).reason);
        expect(await ids()).toEqual(["event-one", "event-two"]);
      }
      // The shared journal refuses the same mistakes by the same codes, and a valid cognitive event
      // by its route: none reaches a partition's sequence.
      const verified = new VerifiedJournal(shared, JOURNAL_EVENT_REGISTRY);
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
        const error = await run(verified as never, request).catch((e: unknown) => e);
        reasons.push((error as JournalDraftRefusedError).reason);
      }
      expect(reasons).toEqual([
        "cognitive-privacy-class",
        "cognitive-provenance-missing",
        "cognitive-privacy-class",
        "cognitive-provenance-missing",
        "cognitive-event-route",
      ]);
      // Only the two cause commands' public events reached the shared journal.
      expect(await database.truth("SELECT count(*) FROM clockgrove.events")).toBe("2");

      const outsider = authorization("a", [
        "public_scene",
        "conversation",
      ]) as unknown as RuntimeAuthorizationContext;
      expect(await journal.readActor(outsider, scope, actorId, { limit: 2_000 })).toEqual([]);
    } finally {
      await database.close();
    }
  });
});
