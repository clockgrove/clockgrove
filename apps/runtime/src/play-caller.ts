import { AsyncLocalStorage } from "node:async_hooks";
import type { IdentityLinkPort, VerifiedToken } from "@clockgrove/application";
import type { ExternalIdentityId, PrincipalId } from "@clockgrove/contracts";
import type { RememberedAuthority } from "./caller-authority.js";
import { withGuestCitations } from "./guest-citations.js";
import { withPlayMetrics } from "./play-metrics.js";

type Activity = Awaited<ReturnType<NonNullable<IdentityLinkPort["admitGuest"]>>>;

function once<T>({
  keepMissing,
  seedAdmission,
}: {
  keepMissing?: boolean;
  seedAdmission?: boolean;
} = {}) {
  const answers = new Map<string, Promise<T>>();
  const lookup = (key: readonly unknown[], read: () => Promise<T>) => {
    const id = JSON.stringify(key);
    const pending = answers.get(id);
    // Admission seeds the exchange before the tool is known. Other MCP tools
    // continue to resolve their own callers independently.
    if (pending && (!seedAdmission || playChecks())) return pending;
    const answer = read();
    answers.set(id, answer);
    // A join can establish a missing identity or membership during this very exchange.
    void answer.then(
      (value) => {
        if (!keepMissing && value === undefined) answers.delete(id);
      },
      () => answers.delete(id),
    );
    return answer;
  };
  return Object.assign(lookup, {
    snapshot: () =>
      Promise.all([...answers].map(async ([key, value]) => [key, await value] as const)),
    seed(entries: readonly (readonly [string, T])[]) {
      for (const [key, value] of entries) answers.set(key, Promise.resolve(value));
    },
  });
}

// Admission precedes parsing the tool name. Hold only reader results, never an authorized
// context: each inner route must still check its own grant and construct its own metadata.
class PlayChecks {
  readonly token = once<VerifiedToken>();
  readonly guest = once<Response>();
  readonly identity = once<ExternalIdentityId | undefined>({ seedAdmission: true });
  readonly principal = once<PrincipalId | undefined>({ seedAdmission: true });
  readonly workspace = once<RememberedAuthority["workspace"]>({ keepMissing: true });
  readonly membership = once<RememberedAuthority["world"]>();
  readonly activity = once<Activity>();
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

// Only resolved reader values cross the internal RPC. Each operation still checks its own
// grant, including on a replay. Never carry promises, HTTP responses or a live cache.
export async function playAdmission() {
  const checks = admissionChecks();
  if (!checks) throw new Error("Missing play exchange");
  return {
    token: await checks.token.snapshot(),
    identity: await checks.identity.snapshot(),
    principal: await checks.principal.snapshot(),
    workspace: await checks.workspace.snapshot(),
    membership: await checks.membership.snapshot(),
    activity: await checks.activity.snapshot(),
  };
}

export async function withPlayAdmission<T>(
  values: Awaited<ReturnType<typeof playAdmission>>,
  work: () => Promise<T>,
) {
  const checks = new PlayChecks();
  checks.token.seed(values.token);
  checks.identity.seed(values.identity);
  checks.principal.seed(values.principal);
  checks.workspace.seed(values.workspace);
  checks.membership.seed(values.membership);
  checks.activity.seed(values.activity);
  const call: { checks?: PlayChecks } = { checks };
  try {
    return await exchange.run(call, () => playRoute(work));
  } finally {
    delete call.checks;
  }
}
