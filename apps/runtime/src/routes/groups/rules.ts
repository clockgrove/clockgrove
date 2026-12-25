import { INSPECT_GRANT } from "../../inspector.js";
import { decodeRuleFiringInput } from "../../rule-inspector.js";
import { runRead } from "../audited-reads.js";
import { type RouteGroup, route } from "../group.js";

declare module "../group.js" {
  interface RouteGroups {
    rules: true;
  }
}

/** A world's rule firings. */
export const rulesRoutes: RouteGroup<"rules"> = {
  id: "rules",
  routes: [
    route({
      path: "/v1/runtime/rule-firings/read",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeRuleFiringInput, server.bindings.ruleFirings),
    }),
  ],
};
