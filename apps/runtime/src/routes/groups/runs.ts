import { decodeRunInspectRequest, decodeRunSearchRequest } from "@clockgrove/contracts";
import { INSPECT_GRANT } from "../../inspector.js";
import { runRead } from "../audited-reads.js";
import { type RouteGroup, route } from "../group.js";

declare module "../group.js" {
  interface RouteGroups {
    runs: true;
  }
}

/** Recorded runs, walked and searched. */
export const runsRoutes: RouteGroup<"runs"> = {
  id: "runs",
  routes: [
    route({
      path: "/v1/runtime/runs/inspect",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeRunInspectRequest, server.bindings.runs?.walk),
    }),
    route({
      path: "/v1/runtime/runs/search",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeRunSearchRequest, server.bindings.runs?.search),
    }),
  ],
};
