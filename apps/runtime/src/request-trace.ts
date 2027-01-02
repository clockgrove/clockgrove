import { ContractDecodeError, w3cTraceparent } from "@clockgrove/contracts";
import { currentTrace, freshTraceId, withTrace } from "@clockgrove/persistence";
import { now } from "./clock.js";
import { databaseWork } from "./database-work.js";
import { type EngineHost, engineSpan } from "./engine-telemetry.js";

function readParent(header: string | null) {
  if (header?.startsWith("00-")) {
    try {
      const parent = w3cTraceparent(header, "traceparent");
      return {
        traceId: parent.slice(3, 35),
        parentSpanId: parent.slice(36, 52),
        flags: Number.parseInt(parent.slice(-2), 16) & 1,
      };
    } catch (error) {
      if (!(error instanceof ContractDecodeError)) throw error;
    }
  }
  return { traceId: databaseWork()?.traceId ?? freshTraceId(), flags: 0 };
}

export async function withRequestTrace(
  request: Request,
  work: () => Promise<Response>,
  host?: EngineHost,
): Promise<Response> {
  // Hosted MCP dispatches an internal Worker request under the outer HTTP trace.
  if (currentTrace()) return work();
  return withParentTrace(request.headers.get("traceparent"), work, host);
}

export async function withParentTrace(
  parent: string | null,
  work: () => Promise<Response>,
  host?: EngineHost,
): Promise<Response> {
  const { traceId, flags, parentSpanId } = readParent(parent);
  const entry = databaseWork();
  if (entry && entry.name === "fetch") entry.traceId = traceId;
  const spanId = freshTraceId().slice(-16);
  const startMs = now();
  let response: Response | undefined;
  try {
    response = await withTrace({ traceId, spanId }, work);
  } finally {
    engineSpan(
      {
        kind: "request",
        name: "clockgrove.request",
        traceId,
        spanId,
        parentSpanId,
        startMs,
        outcome: response && response.status < 400 ? "succeeded" : "failed",
      },
      host,
    );
  }
  const value = `00-${traceId}-${spanId}-0${flags}`;
  // Owner responses have immutable headers. Carry the Workers socket across an upgrade.
  const init =
    response.status === 101 && "webSocket" in response
      ? { status: 101, headers: response.headers, webSocket: response.webSocket }
      : response;
  const result = new Response(response.body, init);
  result.headers.set("traceresponse", value);
  return result;
}
