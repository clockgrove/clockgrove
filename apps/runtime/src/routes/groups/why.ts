import {
  CanonicalNodeError,
  encodeCanonicalNode,
  InspectorRateLimitedError,
  JournalRouteNotFoundError,
  type RuntimeLogIds,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  decodeClientViewTraceRequest,
  decodeDecisionCounterfactualRequest,
  decodeFlashbackMarksRequest,
  decodeFlashbackRequest,
  decodeRecordedWhyRequest,
  encodeFlashback,
} from "@clockgrove/contracts";
import type { FlashbackInput } from "../../flashback.js";
import {
  type CausalEntryInput,
  decodeCausalChainInput,
  entryIdentity,
  INSPECT_GRANT,
  OBSERVE_GRANT,
} from "../../inspector.js";
import type { ClientViewInput } from "../../view-trace.js";
import { runRead } from "../audited-reads.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  entryRefusal,
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    why: true;
  }
}

/** Why something happened: its causes, its moment replayed, and the caller's own view traced. */
export const whyRoutes: RouteGroup<"why"> = {
  id: "why",
  routes: [
    route({
      path: "/v1/runtime/why",
      logs: "causal_chain_inspection_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: recordedWhy,
    }),
    route({
      path: "/v1/runtime/flashback",
      logs: "causal_chain_inspection_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: flashback,
    }),
    route({
      path: "/v1/runtime/flashback/marks",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: flashbackMarks,
    }),
    route({
      path: "/v1/runtime/view-trace",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: viewTrace,
    }),
    route({
      path: "/v1/runtime/causal-chain",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: causalChain,
    }),
    route({
      path: "/v1/runtime/why/counterfactual",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeDecisionCounterfactualRequest,
          server.bindings.runs?.counterfactual,
          64 * 1024, // Seven scoped IDs of up to 1024 UTF-8 bytes, including JSON escaping.
        ),
    }),
  ],
};

/** The logged IDs of a traversal entry: its scope, and its command when it starts from one. */
function entryLogIds(input: CausalEntryInput): RuntimeLogIds {
  return { ...input.scope, ...("commandId" in input ? { commandId: input.commandId } : {}) };
}

/**
 * Input decoding has already finished when an audited port runs or its answer is encoded, so a
 * decode error then is a producer defect: a server failure (500, logged), never the caller's 400.
 */
async function producerDefectsFail<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof ContractDecodeError ||
      error instanceof CanonicalNodeError ||
      error instanceof SyntaxError
    )
      throw new Error("recorded evidence decoding failed", { cause: error });
    throw error;
  }
}

/** Shared-browser Why: the audited inspector narrows its ceiling and output to the public Why. */
function recordedWhy(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  const inspector = server.bindings.inspector;
  return server.audited(request, note, {
    decode: (value): FlashbackInput => {
      const {
        version: _version,
        tenantId,
        worldId,
        timelineId,
        spaceId,
        ...entry
      } = decodeRecordedWhyRequest(value);
      return { scope: { tenantId, worldId, timelineId, spaceId }, ...entry };
    },
    invalid: "invalid_inspection_request",
    port:
      inspector === undefined
        ? undefined
        : {
            deny: (input, principalId, denial, correlationId) =>
              inspector.deny(input, principalId, denial, correlationId),
            inspect: (input, context) =>
              producerDefectsFail(() => inspector.recordedWhy(input, context)),
          },
    // Reuse the audited preview route's 64 KiB transport budget; reject before audit storage.
    maxBodyBytes: 64 * 1024,
    right,
    seed: entryIdentity,
    ids: entryLogIds,
    answer: (view) => {
      note.outcome = "read";
      return jsonResponse(view);
    },
    refuse: (error) => entryRefusal(note, error),
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}

/** A flashback: the entry's moment replayed from the journal, its context and recorded causes. */
function flashback(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  const flashback = server.bindings.flashback;
  return server.audited(request, note, {
    decode: (value): FlashbackInput => {
      const {
        version: _version,
        tenantId,
        worldId,
        timelineId,
        spaceId,
        ...entry
      } = decodeFlashbackRequest(value);
      return { scope: { tenantId, worldId, timelineId, spaceId }, ...entry };
    },
    invalid: "invalid_inspection_request",
    port:
      flashback === undefined
        ? undefined
        : {
            deny: (input, principalId, denial, correlationId) =>
              flashback.deny(input, principalId, denial, correlationId),
            inspect: (input, context) =>
              // Encoded inside the port, so an encoder defect is a server failure too.
              producerDefectsFail(async () =>
                encodeFlashback(await flashback.inspect(input, context)),
              ),
          },
    // Reuse the audited preview route's 64 KiB transport budget; reject before audit storage.
    maxBodyBytes: 64 * 1024,
    right,
    seed: entryIdentity,
    ids: entryLogIds,
    answer: (body) => {
      note.outcome = "read";
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    refuse: (error) =>
      error instanceof JournalRouteNotFoundError
        ? refusal(note, "world_not_ready", 409)
        : entryRefusal(note, error),
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}

/** The moments that changed a surface's zones, under the observe grant. */
async function flashbackMarks(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const call = decodeFlashbackMarksRequest(await readBoundedJson(request));
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = {
      tenantId: call.tenantId,
      worldId: call.worldId,
      timelineId: call.timelineId,
      spaceId: call.spaceId,
      ...metadata,
    };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
    note.authorization = "authorized";
    const marks = server.bindings.observation?.marks;
    if (marks === undefined) return refusal(note, "inspector_unavailable", 503);
    const read = await marks(call, context);
    note.outcome = "read";
    return jsonResponse(read);
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}

/** Client view → audience decision → projection revision, for the caller's own view. */
function viewTrace(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: (value): ClientViewInput => {
      const decoded = decodeClientViewTraceRequest(value);
      const { tenantId, worldId, timelineId, spaceId } = decoded;
      return { scope: { tenantId, worldId, timelineId, spaceId }, request: decoded };
    },
    invalid: "invalid_inspection_request",
    port: server.bindings.viewTrace,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (trace) => {
      note.outcome = "read";
      return jsonResponse(trace);
    },
    refuse: (error) =>
      error instanceof JournalRouteNotFoundError
        ? refusal(note, "world_not_ready", 409)
        : error instanceof InspectorRateLimitedError
          ? refusal(note, "inspection_rate_limited", 429)
          : undefined,
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "scene_observation_failed"],
  });
}

/** Responses carry stable codes only: no exception class names, no other tenant's facts. */
function causalChain(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodeCausalChainInput,
    invalid: "invalid_inspection_request",
    port: server.bindings.inspector,
    right,
    seed: entryIdentity,
    ids: entryLogIds,
    answer: (view) => {
      note.outcome = "read";
      return jsonResponse(encodeCanonicalNode(view));
    },
    // An unknown ID, another tenant's and another world's entry are one answer.
    refuse: (error) => entryRefusal(note, error),
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}
