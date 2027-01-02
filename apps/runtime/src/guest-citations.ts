import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";

const signingKey = new AsyncLocalStorage<string | undefined>();

export function runWithGuestCitations<T>(
  env: { readonly RUNTIME_SIGNING_SECRET?: string },
  operation: () => T,
): T {
  return signingKey.run(env.RUNTIME_SIGNING_SECRET, operation);
}

export function withGuestCitations<E extends { readonly RUNTIME_SIGNING_SECRET?: string }>(
  fetch: (request: Request, env: E) => Promise<Response>,
) {
  return (request: Request, env: E) => runWithGuestCitations(env, () => fetch(request, env));
}

// Journal keys can encode rooms, actions and private hearing positions.
export function guestCitation(id: string) {
  const key = signingKey.getStore();
  if (!key) throw new Error("Guest citations require a runtime signing key");
  const mac = createHmac("sha256", key).update("clockgrove/guest-citation/v1:").update(id);
  return "perceived:" + mac.digest("hex");
}

// Players can also cite the original id from their own action receipt.
export function citationOf(id: string) {
  return /^perceived:[a-f0-9]{64}$/u.test(id) ? id : guestCitation(id);
}

// Only in-process calls can dispatch a place read or receive uncited journal keys.
export const placeReads = new WeakMap<Request, "sceneView" | "perceptions" | "commandContext">();

// Like placeReads, only an in-process request can collect attribution. Principal
// ids stay off the HTTP and tool surfaces, even when a guest retries a key.
export interface WritingSources {
  place?: string;
  made?: Record<string, string>;
}
/** The shared tools consume only these fields of the owner's observation. */
export interface LookNews {
  opening?: string;
  perceived: string[];
  speech: readonly { readonly text: string }[];
  items: readonly ({ text: string } | { speech: { readonly text: string } })[];
}
export interface NewsRequest {
  entering: boolean;
  placeId?: string;
}
export interface PrivateRead {
  joining?: true;
  targets?: true;
  news?: NewsRequest & { value?: LookNews };
  onWorld?: (world: Record<string, unknown>) => void;
  writers?: WritingSources;
  muted?: ReadonlySet<string>;
}
export const writingSources = new WeakMap<object, WritingSources>();
export const privateReads = new WeakMap<Request, PrivateRead>();

export function citeItems(items: Record<string, unknown>[]) {
  return items.map((item) =>
    Array.isArray(item.eventIds) ? { ...item, eventIds: item.eventIds.map(guestCitation) } : item,
  );
}

export function openedEvents<T extends { eventId?: unknown }>(ids: readonly string[], events: T[]) {
  const known = new Set(events.map((event) => event.eventId));
  const unknownEventIndexes = ids.flatMap((id, index) =>
    known.has(citationOf(id)) ? [] : [index],
  );
  return { events, ...(unknownEventIndexes.length && { unknown: true, unknownEventIndexes }) };
}
