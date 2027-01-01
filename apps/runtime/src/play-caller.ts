import { AsyncLocalStorage } from "node:async_hooks";
import type { VerifiedToken } from "@clockgrove/application";
import type { CheckedCaller } from "@clockgrove/persistence";
import { withGuestCitations } from "./guest-citations.js";
import { withPlayMetrics } from "./play-metrics.js";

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
  return Object.assign(lookup, { forget: () => answers.clear() });
}

// Admission precedes parsing the tool name. Hold only reader results, never an authorized
// context: each inner route must still check its own grant and construct its own metadata.
class PlayChecks {
  readonly token = once<VerifiedToken>();
  readonly guest = once<Response>();
  readonly caller = once<CheckedCaller | undefined>((caller) => caller?.stands === true);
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
