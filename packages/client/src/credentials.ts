import {
  type BrowserScope,
  CONNECTION_TICKET_ROUTE,
  type ConnectionTicket,
  decodeConnectionTicket,
} from "@clockgrove/contracts/client";
import { SCENE_RECONNECT } from "./scene-stream.js";
import { type CallTrace, type Traced, type TraceOptions, traceCall } from "./trace.js";
import { ApiRefusal, refusalFrom, tokenFrom } from "./world-client.js";

/**
 * Returns a fresh token from one of the world's trusted issuers. The SDK calls it for every HTTP
 * request, for every connection-ticket exchange (each scene connect, reconnect and renewal before the
 * token's authentication expires) and again when a ticket would expire too soon to open a socket; it never keeps the token.
 */
export type CredentialProvider = () => Promise<string>;

/**
 * Engineering decision: a ticket with 5 s or less left is not used, since the socket upgrade that
 * follows the exchange may not reach the server before it expires; the exchange runs again. What is
 * left is the answer's `expiresInMs` less the time since the exchange was sent, on the monotonic
 * clock, so a device clock that is ahead of the server's does not make every ticket look stale.
 */
export const TICKET_RENEW_MARGIN_MS = 5_000;
// Engineering decision: two retries of a failed exchange, after `SCENE_RECONNECT`'s 1 s first delay
// and then double it, the reconnect schedule's first two steps.
const TICKET_RETRY_DELAYS_MS = [SCENE_RECONNECT.firstDelayMs, SCENE_RECONNECT.firstDelayMs * 2];
// A banned membership is refused whatever the token: a fresh one cannot change the answer.
const MEMBERSHIP_BANNED = "membership-banned";

/** A ticket and the monotonic clock's reading when the exchange that issued it was sent. */
export interface IssuedConnectionTicket extends ConnectionTicket {
  readonly sentAt: number;
}

interface TicketOptions extends TraceOptions {
  readonly fetch?: typeof fetch;
  // A monotonic clock in milliseconds; only differences between its readings are used.
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

/**
 * Exchanges a fresh token for a scene connection ticket of one scope. A transport failure, 429 or
 * 5xx (a 401 `issuer-unavailable` counts as 503) and a ticket about to expire are retried
 * (`TICKET_RETRY_DELAYS_MS`); any other 401 but `membership-banned` is retried once with a fresh
 * token. Anything else
 * throws `ApiRefusal` with the status and the answer's reason, 503 for a transport or decoding
 * failure, or 401 when the provider gives no token. An aborted `signal` stops it at once, even while
 * the provider is still producing a token, throwing the signal's reason, and is passed to each
 * `fetch`.
 */
export function connectionTicket(
  origin: string,
  scope: BrowserScope,
  credential: CredentialProvider,
  options: TicketOptions = {},
): Traced<IssuedConnectionTicket> {
  return traceCall(options, (trace) => exchangeTicket(origin, scope, credential, options, trace));
}

export async function exchangeTicket(
  origin: string,
  scope: BrowserScope,
  credential: CredentialProvider,
  options: TicketOptions,
  trace: CallTrace,
): Promise<IssuedConnectionTicket> {
  const now = options.now ?? (() => performance.now());
  const { signal } = options;
  const { tenantId, worldId, timelineId, spaceId } = scope;
  let refreshed = false;
  for (let retry = 0; ; retry++) {
    const token = await tokenFrom(credential, signal);
    let status: number;
    let reason: string | undefined;
    let wait = true;
    signal?.throwIfAborted();
    const sentAt = now();
    try {
      const response = await trace.send(
        new URL(CONNECTION_TICKET_ROUTE, origin),
        {
          method: "POST",
          cache: "no-store",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ tenantId, worldId, timelineId, spaceId }),
          ...(signal === undefined ? {} : { signal }),
        },
        options.fetch,
      );
      status = response.status;
      if (response.ok) {
        const ticket = decodeConnectionTicket(await response.json());
        if (ticket.expiresInMs - (now() - sentAt) > TICKET_RENEW_MARGIN_MS)
          return { ...ticket, sentAt };
        // A fresh token yields a fresh ticket at once; there is nothing to wait out.
        status = 503;
        wait = false;
      } else {
        ({ status, reason } = await refusalFrom(response));
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      status = 503;
    }
    if (status === 401 && !refreshed && reason !== MEMBERSHIP_BANNED) {
      refreshed = true;
      retry--;
      continue;
    }
    const delay = TICKET_RETRY_DELAYS_MS[retry];
    if ((status !== 429 && status < 500) || delay === undefined)
      throw new ApiRefusal(status, reason, trace.traceId);
    if (wait) await pause(delay, signal);
  }
}

function pause(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}
