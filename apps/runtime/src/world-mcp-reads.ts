import {
  decodeDecisionCounterfactualRequest,
  decodeEntitySelectionRequest,
  decodeObservationRequest,
  decodeRecordedWhyRequest,
  decodeRunInspectRequest,
  decodeRunSearchRequest,
  decodeWorldDirectoryRequest,
} from "@clockgrove/contracts";
import { decodeCausalChainInput } from "./inspector.js";
import { decodeJournalInput } from "./journal-inspector.js";
import { decodeModelCallSearch } from "./model-calls.js";
import type { GameEventQuery } from "./private-game-events.js";

// Engineering decision for metadata reads: bound serialized arguments at 64 KiB in addition to
// each application's strict decoder. This is not an MCP protocol limit.
export const WORLD_MCP_READ_MAX_ARGUMENT_BYTES = 64 * 1024;

export const WORLD_MCP_READ_TOOLS = [
  "world_directory",
  "world_status",
  "entity_inspect",
  "command_receipt",
  "run_receipt",
  "run_search",
  "model_call_search",
  "world_journal",
  "event_why",
  "decision_counterfactual",
] as const;
export type WorldMcpReadTool = (typeof WORLD_MCP_READ_TOOLS)[number];

/** Trusted in-process RuntimeWorker dispatch; never a caller-selected network client. */
export interface WorldMcpReadApplication {
  fetch(request: Request): Promise<Response>;
}

export type WorldMcpReadResult =
  | { readonly ok: true; readonly status: number; readonly value: unknown }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code:
        | "invalid_tool_input"
        | "authentication_refused"
        | "authorization_refused"
        | "read_rate_limited"
        | "read_refused"
        | "read_unavailable";
    };

const reads: Readonly<
  Record<WorldMcpReadTool, { readonly path: string; readonly decode: (value: unknown) => unknown }>
> = {
  world_directory: {
    path: "/v1/runtime/world-directory",
    decode: decodeWorldDirectoryRequest,
  },
  world_status: { path: "/v1/runtime/world-status", decode: decodeObservationRequest },
  entity_inspect: { path: "/v1/runtime/entity", decode: decodeEntitySelectionRequest },
  command_receipt: {
    path: "/v1/runtime/causal-chain",
    decode(value) {
      const entry = decodeCausalChainInput(value);
      if (!("commandId" in entry)) throw new Error("command entry required");
      return entry;
    },
  },
  run_receipt: { path: "/v1/runtime/runs/inspect", decode: decodeRunInspectRequest },
  run_search: { path: "/v1/runtime/runs/search", decode: decodeRunSearchRequest },
  model_call_search: { path: "/v1/runtime/model-calls/search", decode: decodeModelCallSearch },
  world_journal: { path: "/v1/runtime/journal", decode: decodeJournalInput },
  decision_counterfactual: {
    path: "/v1/runtime/why/counterfactual",
    decode: decodeDecisionCounterfactualRequest,
  },
  event_why: { path: "/v1/runtime/why", decode: decodeRecordedWhyRequest },
};

/** Path into the owner-only world debugger for a tool call, or undefined when it is not one world. */
export function worldDebuggerLink(name: WorldMcpReadTool, args: unknown): string | undefined {
  if (name === "world_directory") return undefined;
  const a = args as Record<string, unknown>;
  const path = ["worlds", a.tenantId, a.worldId, a.timelineId, a.spaceId]
    .map((part) => encodeURIComponent(String(part)))
    .join("/");
  const query = (params: Record<string, unknown>): string =>
    `/${path}?${new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]))}`;
  switch (name) {
    case "world_status":
      return `/${path}?debugger`;
    case "world_journal":
    case "command_receipt":
      return query({ debugger: "journal" });
    case "event_why":
      return typeof a.eventId === "string"
        ? query({ debugger: "journal", event: a.eventId })
        : query({ debugger: "journal" });
    case "entity_inspect":
      return query({ debugger: "actors", actor: a.objectId });
    case "run_search":
      return query({ debugger: "runs" });
    case "decision_counterfactual":
      return typeof a.commandId === "string"
        ? query({ debugger: "journal" })
        : query({ debugger: "runs", run: a.runId });
    case "model_call_search":
    case "run_receipt":
      return typeof a.runId === "string"
        ? query({ debugger: "runs", run: a.runId })
        : query({ debugger: "runs" });
  }
}

/** An internal tool adapter, with fresh credentials on every call and no retained connection state. */
export async function readWorldMcpTool(
  application: WorldMcpReadApplication,
  invocation: unknown,
  credential: string,
): Promise<WorldMcpReadResult> {
  let path: string;
  let body: string;
  try {
    if (typeof invocation !== "object" || invocation === null || Array.isArray(invocation))
      throw new Error("tool invocation required");
    const input = invocation as Record<string, unknown>;
    if (
      Object.keys(input).sort().join(",") !== "arguments,name" ||
      typeof input.name !== "string" ||
      !WORLD_MCP_READ_TOOLS.some((name) => name === input.name)
    )
      throw new Error("unknown tool or invocation fields");
    const read = reads[input.name as WorldMcpReadTool];
    read.decode(input.arguments);
    body = JSON.stringify(input.arguments);
    if (
      body === undefined ||
      new TextEncoder().encode(body).length > WORLD_MCP_READ_MAX_ARGUMENT_BYTES
    )
      throw new Error("arguments exceed limit");
    // Validate the bytes that are actually dispatched, without forwarding non-JSON caller values.
    read.decode(JSON.parse(body));
    path = read.path;
  } catch {
    return { ok: false, status: 400, code: "invalid_tool_input" };
  }
  return dispatchRead(application, path, credential, body);
}

export function readGameEvents(
  games: WorldMcpReadApplication,
  credential: string,
  query: GameEventQuery,
) {
  const params = new URLSearchParams({ events: JSON.stringify(query) });
  return dispatchRead(games, `/v1/private-games?${params}`, credential);
}

/** Dispatch only to the bound private game service, which authorizes and audits each page. */
export async function readGameClientCalls(
  games: WorldMcpReadApplication,
  args: unknown,
  credential: string,
): Promise<WorldMcpReadResult> {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return { ok: false, status: 400, code: "invalid_tool_input" };
  const { gameId, after, limit } = args as Record<string, unknown>;
  if (typeof gameId !== "string" || !/^[a-f0-9-]{36}$/u.test(gameId))
    return { ok: false, status: 400, code: "invalid_tool_input" };
  const page = new URLSearchParams();
  if (after !== undefined) page.set("after", String(after));
  if (limit !== undefined) page.set("limit", String(limit));
  return dispatchRead(games, `/v1/private-games/${gameId}/calls?${page}`, credential);
}

async function dispatchRead(
  application: WorldMcpReadApplication,
  path: string,
  credential: string,
  body?: string,
): Promise<WorldMcpReadResult> {
  if (typeof credential !== "string" || !/^\S+$/u.test(credential))
    return { ok: false, status: 401, code: "authentication_refused" };
  try {
    const response = await application.fetch(
      new Request(`https://world-mcp.internal${path}`, {
        ...(body !== undefined && { method: "POST", body }),
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      }),
    );
    if (response.ok) return { ok: true, status: response.status, value: await response.json() };
    // Response text and exceptions can contain private context; only fixed categories cross MCP.
    const status = response.status;
    const code =
      status === 401
        ? "authentication_refused"
        : status === 403
          ? "authorization_refused"
          : status === 429
            ? "read_rate_limited"
            : status >= 500
              ? "read_unavailable"
              : "read_refused";
    return { ok: false, status, code };
  } catch {
    return { ok: false, status: 503, code: "read_unavailable" };
  }
}
