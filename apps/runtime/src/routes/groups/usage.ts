import {
  ContractDecodeError,
  decodeBrowserScope,
  decodeUsageAdmissionHookRequest,
  decodeUsageBudgetRequest,
  decodeUsageQueryRequest,
  decodeUsageWebhookRequest,
} from "@clockgrove/contracts";
import { INSPECT_GRANT } from "../../inspector.js";
import type { AuditedPort } from "../../worker.js";
import { runRead } from "../audited-reads.js";
import { type RouteGroup, route } from "../group.js";

declare module "../group.js" {
  interface RouteGroups {
    usage: true;
  }
  interface RouteBindings {
    readonly refereeBudgets?: AuditedPort<
      ReturnType<typeof decodeRefereeBudget>,
      { enabled: boolean; limitMicrousd: number }
    >;
  }
}

/** Usage, its budgets and the callbacks told of it. */
export const usageRoutes: RouteGroup<"usage"> = {
  id: "usage",
  routes: [
    route({
      path: "/v1/runtime/usage/query",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeUsageQueryRequest, server.bindings.usage),
    }),
    route({
      path: "/v1/runtime/usage/webhook",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "usage-callback" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeUsageWebhookRequest,
          server.bindings.usageWebhooks,
        ),
    }),
    route({
      path: "/v1/runtime/usage/referee",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeRefereeBudget, server.bindings.refereeBudgets),
    }),
    route({
      path: "/v1/runtime/usage/budget",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeUsageBudgetRequest,
          server.bindings.usageBudgets,
        ),
    }),
    route({
      path: "/v1/runtime/usage/admission-hook",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "usage-callback" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeUsageAdmissionHookRequest,
          server.bindings.usageAdmissionHooks,
        ),
    }),
  ],
};

function decodeRefereeBudget(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("referee", "expected settings");
  const { version, enabled, limitMicrousd, ...scope } = value as Record<string, unknown>;
  if (
    version !== 1 ||
    typeof enabled !== "boolean" ||
    typeof limitMicrousd !== "number" ||
    !Number.isSafeInteger(limitMicrousd) ||
    limitMicrousd < 0
  )
    throw new ContractDecodeError(
      "referee",
      "expected version 1, enabled and a nonnegative integer limitMicrousd",
    );
  return { scope: decodeBrowserScope(scope), enabled, limitMicrousd };
}
