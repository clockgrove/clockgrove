import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type CognitiveEventDraft, decodeOpaqueId } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  type PostgreSqlClient,
  PostgreSqlCognitiveJournal,
  PostgreSqlPerceptionStore,
  RelationshipRouteError,
} from "../src/index.js";

// The refusal reads only the draft's type, so any RelationshipRevised draft shows it.
const draft = {
  schemaVersion: 1,
  eventId: decodeOpaqueId("relationship-revision:x", "EventId"),
  type: "RelationshipRevised",
  actorId: "alice",
  simulationTime: 0n,
  privacyClass: "private_cognition",
  payloadHash: "sha256:x",
  payload: {},
} as unknown as CognitiveEventDraft;
const authorization = {} as RuntimeAuthorizationContext;

describe("relationship revisions have no writer yet", () => {
  it("refuses them in both writers of cognitive_events before any query", async () => {
    const queries: string[] = [];
    const client: PostgreSqlClient = {
      async query(text) {
        queries.push(text);
        return { rows: [] };
      },
    };
    const scope = { tenantId: "t", worldId: "w", timelineId: "main" };
    await expect(
      new PostgreSqlCognitiveJournal(client).append(
        authorization,
        scope,
        { commandId: "c", authorityDecisionId: "d" },
        [draft],
      ),
    ).rejects.toMatchObject({ code: "relationship-route" });
    await expect(
      new PostgreSqlPerceptionStore(client).record(
        authorization,
        { ...scope, partitionId: "p" },
        0n,
        1n,
        [{ commandId: "c", draft }],
      ),
    ).rejects.toBeInstanceOf(RelationshipRouteError);
    expect(queries).toEqual([]);
  });
});
