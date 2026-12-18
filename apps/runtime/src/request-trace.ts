import { ContractDecodeError, w3cTraceparent } from "@clockgrove/contracts";
import { currentTrace, freshTraceId, withTrace } from "@clockgrove/persistence";

function readParent(header: string | null) {
  if (header?.startsWith("00-")) {
    try {
      const parent = w3cTraceparent(header, "traceparent");
      return {
        traceId: parent.slice(3, 35),
        flags: Number.parseInt(parent.slice(-2), 16) & 1,
      };
    } catch (error) {
      if (!(error instanceof ContractDecodeError)) throw error;
    }
  }
  return { traceId: freshTraceId(), flags: 0 };
}

export async function withRequestTrace(
  request: Request,
  work: () => Promise<Response>,
): Promise<Response> {
  // Hosted MCP dispatches an internal Worker request under the outer HTTP trace.
  if (currentTrace()) return work();
  const { traceId, flags } = readParent(request.headers.get("traceparent"));
  const response = await withTrace({ traceId }, work);
  const spanId = freshTraceId().slice(-16);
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
