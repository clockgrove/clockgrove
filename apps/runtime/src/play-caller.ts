import { AsyncLocalStorage } from "node:async_hooks";
import type { VerifiedToken } from "@clockgrove/application";
import type { CheckedCaller } from "@clockgrove/persistence";
import { withGuestCitations } from "./guest-citations.js";
import { withPlayMetrics } from "./play-metrics.js";
import type { RuntimeScope } from "./types.js";

function once<T>(keep: (value: T) => boolean = (value) => value !== undefined) {
  const answers = new Map<string, Promise<T>>();
  const lookup = (key: readonly unknown[], read: () => Promise<T>) => {
    const id = JSON.stringify(key);
    const pending = answers.get(id);
    if (pending) return pending;
    const answer = read();
    answers.set(id, answer);
    // A join can establish a missing identity or membership during this very exchange.
    void answer.then(
      (value) => {
        if (!keep(value)) answers.delete(id);
      },
      () => answers.delete(id),
    );
    return answer;
  };
  return Object.assign(lookup, {
    forget: () => answers.clear(),
    snapshot: () =>
      Promise.all([...answers].map(async ([key, value]) => [key, await value] as const)),
    seed(entries: readonly (readonly [string, T])[]) {
      for (const [key, value] of entries) answers.set(key, Promise.resolve(value));
    },
  });
}

// Admission precedes SDK dispatch. Hold only reader results, never an authorized
// context: each inner route must still check its own grant and construct its own metadata.
class PlayChecks {
  request?: Request;
  prefix?: Uint8Array;
  visiting?: "act" | "read";
  act?: { token: string; action?: Record<string, unknown> };
  history?: { id: string; summary: Record<string, unknown> };
  recorded?: string;
  guestBytes?: number;
  door?: CheckedCaller;
  commandId?: string;
  picked?: { commandId: string; revision?: bigint };
  used = false;
  install(caller: CheckedCaller) {
    this.door = caller;
    const { scope, play } = caller;
    if (scope && play?.home) {
      this.commandId = play.commandId;
      this.played.seed([
        [JSON.stringify([scope.tenantId, scope.worldId, play.player]), play.played],
      ]);
    }
  }
  readonly token = once<VerifiedToken>();
  readonly guest = once<Response>();
  readonly caller = once<CheckedCaller | undefined>(
    (caller) => caller?.stands === true || !!caller?.play,
  );
  readonly played = once<boolean>();
}

const exchange = new AsyncLocalStorage<{ checks?: PlayChecks }>();
const inner = new AsyncLocalStorage<true>();

/** Only shared play enters this context. Neither a header nor a serialized request carries it. */
export function playRoute<T>(work: () => Promise<T>) {
  return admissionChecks() ? inner.run(true, work) : work();
}

export const admissionChecks = () => exchange.getStore()?.checks;
export const playChecks = () => (inner.getStore() ? admissionChecks() : undefined);

/** Only the room asked about and its owning place can use this preparation. */
export function playDestination(scope: RuntimeScope, principalId: string) {
  const caller = playChecks()?.door;
  const asked = caller?.scope;
  if (
    asked &&
    (caller.principalId === principalId || caller.play?.player === principalId) &&
    scope.tenantId === asked.tenantId &&
    scope.worldId === asked.worldId &&
    scope.timelineId === asked.timelineId &&
    (scope.spaceId === asked.spaceId || scope.spaceId === caller.play?.home)
  )
    return caller.play;
  return undefined;
}

/** The guest issuer and the tool ask the same GET for the token's destination and standing. */
export async function guestLookup(token: string, read: () => Promise<Response>): Promise<Response> {
  const checks = admissionChecks();
  return checks ? (await checks.guest([token], read)).clone() : read();
}

export function withPlayCalls<E extends { readonly RUNTIME_SIGNING_SECRET?: string }>(
  fetch: (request: Request, env: E) => Promise<Response>,
) {
  const serve = withGuestCitations(fetch);
  return (request: Request, env: E) => {
    if (
      request.method !== "POST" ||
      new URL(request.url).pathname !== "/mcp" ||
      exchange.getStore()
    )
      return serve(request, env);
    const call: { checks?: PlayChecks } = { checks: new PlayChecks() };
    return exchange.run(call, async () => {
      try {
        return await withPlayMetrics(() => serve(request, env));
      } finally {
        // Background tasks can outlive the response. Drop all credentials and reader results.
        delete call.checks;
      }
    });
  };
}

// Only resolved reader values cross the internal RPC. Each operation still checks its own
// grant, including on a replay. Never carry promises, HTTP responses or a live cache.
export async function playAdmission() {
  const checks = admissionChecks();
  if (!checks) throw new Error("Missing play exchange");
  return {
    token: await checks.token.snapshot(),
    caller: await checks.caller.snapshot(),
  };
}

export async function withPlayAdmission<T>(
  values: Awaited<ReturnType<typeof playAdmission>>,
  work: () => Promise<T>,
) {
  const checks = new PlayChecks();
  checks.token.seed(values.token);
  checks.caller.seed(values.caller);
  for (const [, caller] of values.caller) if (caller?.play) checks.install(caller);
  const call: { checks?: PlayChecks } = { checks };
  try {
    return await exchange.run(call, () => playRoute(work));
  } finally {
    delete call.checks;
  }
}
