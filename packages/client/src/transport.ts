import {
  type BrowserScope,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "@clockgrove/contracts/client";
import { type CredentialProvider, exchangeTicket, TICKET_RENEW_MARGIN_MS } from "./credentials.js";
import type { ProjectionSocket } from "./scene-stream.js";
import { type Traced, type TraceOptions, traceCall } from "./trace.js";
/** Platform WebSocket transport adapter; protocol client and fakes remain renderer/environment neutral. */
export function webSocketTransport(
  url: URL,
  protocols?: string[],
  renewAt?: number,
): ProjectionSocket {
  const socket = new WebSocket(url, protocols);
  const closed = new Promise<void>((resolve) =>
    socket.addEventListener("close", () => resolve(), { once: true }),
  );
  const adapter: ProjectionSocket = {
    closed,
    ...(renewAt === undefined ? {} : { renewAt }),
    get protocol() {
      return socket.protocol;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => socket.send(data),
    close: () => socket.close(),
  };
  socket.addEventListener("open", () => adapter.onopen?.());
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") adapter.onmessage?.({ data: event.data });
    else adapter.onerror?.();
  });
  socket.addEventListener("close", () => adapter.onclose?.());
  socket.addEventListener("error", () => adapter.onerror?.());
  return adapter;
}

export type SceneSocketFactory = (
  scope: BrowserScope,
  credential: CredentialProvider,
  // Aborts the ticket exchange when the connect it serves is retired or times out.
  signal?: AbortSignal,
) => ProjectionSocket | Promise<ProjectionSocket>;

/**
 * Exchanges a fresh token for a connection ticket (`connectionTicket`), then opens `/v1/projection`
 * with the ticket as a subprotocol. The token itself never reaches the socket. The socket is renewed
 * `TICKET_RENEW_MARGIN_MS` before the token's authentication expires, measured from the answer's
 * `authenticationExpiresInMs` and when the exchange was sent. An aborted `signal` stops the exchange
 * and opens no socket.
 */
export function sceneSocket(
  scope: BrowserScope,
  credential: CredentialProvider,
  origin: string,
  options: TraceOptions & { readonly fetch?: typeof fetch; readonly signal?: AbortSignal } = {},
): Traced<ProjectionSocket> {
  return traceCall(options, async (trace) => {
    const { ticket, sentAt, authenticationExpiresInMs } = await exchangeTicket(
      origin,
      scope,
      credential,
      options,
      trace,
    );
    options.signal?.throwIfAborted();
    const url = new URL("/v1/projection", origin.replace(/^http/u, "ws"));
    for (const key of ["tenantId", "worldId", "timelineId", "spaceId"] as const)
      url.searchParams.set(key, scope[key]);
    return webSocketTransport(
      url,
      [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`],
      sentAt + authenticationExpiresInMs - TICKET_RENEW_MARGIN_MS,
    );
  });
}
