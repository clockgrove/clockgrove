import { decodeGraphTraversalInput, GRAPH_ROUTES } from "../../graph-inspector.js";
import { INSPECT_GRANT } from "../../inspector.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { graphRefusal, jsonResponse, type RequestNote } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    graph: true;
  }
}

/** The world graph. */
export const graphRoutes: RouteGroup<"graph"> = {
  id: "graph",
  routes: GRAPH_ROUTES.map((path) =>
    route({
      path,
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: graphTraversal,
    }),
  ),
};

/**
 * A world graph traversal: the journal window's grant and audit. A bound over the decided ones is a
 * typed 422 before anything is read; the statement deadline a typed 503; never a partial answer.
 */
function graphTraversal(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeGraphTraversalInput,
    invalid: "invalid_inspection_request",
    port: server.bindings.graphTraversal,
    right,
    // No command names this read: its request ID is its own.
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (walk) => {
      note.outcome = "read";
      return jsonResponse(walk);
    },
    refuse: (error) => graphRefusal(note, error),
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}
