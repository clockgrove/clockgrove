import { InspectorRateLimitedError, JournalRouteNotFoundError } from "@clockgrove/application";
import { INSPECT_GRANT } from "../../inspector.js";
import { decodeJournalInput } from "../../journal-inspector.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, refusal } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    journal: true;
  }
}

/** The world debugger's journal window. */
export const journalRoutes: RouteGroup<"journal"> = {
  id: "journal",
  routes: [
    route({
      path: "/v1/runtime/journal",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: journalPage,
    }),
  ],
};

/** A journal window and replay: the runtime-state view's grant, codes and audit. */
function journalPage(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeJournalInput,
    invalid: "invalid_inspection_request",
    port: server.bindings.journalPages,
    right,
    // No command names this read: its request ID is its own.
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (page) => {
      note.outcome = "read";
      return jsonResponse(page);
    },
    refuse: (error) =>
      error instanceof JournalRouteNotFoundError
        ? refusal(note, "space_not_found", 404)
        : error instanceof InspectorRateLimitedError
          ? refusal(note, "inspection_rate_limited", 429)
          : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}
