import { INSPECT_GRANT } from "../../inspector.js";
import { decodeModelCallSearch } from "../../model-calls.js";
import { decodeModelCostQuery } from "../../model-costs.js";
import { decodeModelRerun, decodeRerunBudget } from "../../model-rerun.js";
import { decodeOwnerWorldQuery } from "../../owner-worlds.js";
import { runRead } from "../audited-reads.js";
import { type RouteGroup, route } from "../group.js";

declare module "../group.js" {
  interface RouteGroups {
    models: true;
  }
}

/** What model calls cost, and the calls themselves, searched and run again. */
export const modelsRoutes: RouteGroup<"models"> = {
  id: "models",
  routes: [
    route({
      path: "/v1/runtime/private-worlds/inspect",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeOwnerWorldQuery,
          server.bindings.runs?.ownerWorlds,
        ),
    }),
    route({
      path: "/v1/runtime/model-costs/query",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeModelCostQuery,
          server.bindings.runs?.modelCosts,
        ),
    }),
    route({
      path: "/v1/runtime/model-calls/search",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeModelCallSearch,
          server.bindings.runs?.modelCalls,
        ),
    }),
    route({
      path: "/v1/runtime/model-calls/rerun",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        // Bound decoded JSON memory while allowing a manifest and inline provisioning byte arrays.
        runRead(
          server,
          request,
          note,
          right,
          decodeModelRerun,
          server.bindings.runs?.rerun,
          8 * 1024 * 1024,
        ),
    }),
    route({
      path: "/v1/runtime/model-calls/rerun-budget",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeRerunBudget,
          server.bindings.runs?.rerunBudget,
          64 * 1024,
        ),
    }),
  ],
};
