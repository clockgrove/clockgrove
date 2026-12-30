// The Worker publishes one visitor policy with each definition. Credentials belong to
// the installation across those definitions, including when a deployment rolls back.
import { now } from "./clock.js";
import { clientOrigins, withCors } from "./cors.js";
import { openGuestActions, type VisitorSql } from "./guest-actions.js";
import { isGuestRoute, openGuestIssuer } from "./guest-shared.js";
import {
  DIGEST_HEADER,
  type GuestEnvironment,
  guestLedger,
  readGuestDefinition,
  recordHome,
} from "./living-guests.js";
import { admitDeferred } from "./request-admission.js";

export const GUEST_OWNER = "living-guests";
const DIGEST = /^[0-9a-f]{64}$/u;
type Options = Parameters<typeof openGuestIssuer>[0];
type PublishedVisitors = {
  state: Options["scope"];
  policy: Options["policy"] & { spaceDefinitions: readonly { id: string }[] };
};
type VisitorStub = (name: string) => { fetch(request: Request): Promise<Response> };
const json = (value: unknown, status: number) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

export const isVisitorRoute = (pathname: string) => /^\/v1\/private-games(?:\/|$)/u.test(pathname);

async function forward(request: Request, env: GuestEnvironment, stub: VisitorStub | undefined) {
  const { RUNTIME_ORIGIN: origin, ASSETS_BUCKET: bucket, PRIVATE_GAME_DEFINITION: digest } = env;
  if (!stub || !origin || !bucket || !digest || !DIGEST.test(digest))
    return (await admitDeferred(request, env)) ?? json({ error: "private-games-not-served" }, 404);
  const headers = new Headers(request.headers);
  headers.set(DIGEST_HEADER, digest);
  return stub(isGuestRoute(new URL(request.url).pathname) ? GUEST_OWNER : digest).fetch(
    new Request(request, { headers }),
  );
}

/** `/v1/private-games*` on a deployed world, with the CORS the local world's entry gives it. */
export async function serveVisitors(
  request: Request,
  env: GuestEnvironment,
  stub: VisitorStub | undefined,
) {
  const response = await withCors(request, clientOrigins(env.CLIENT_ORIGINS), () =>
    forward(request, env, stub),
  );
  if (response.headers.has("access-control-allow-headers"))
    response.headers.append("access-control-allow-headers", "clockgrove-call");
  if (response.headers.has("access-control-expose-headers"))
    response.headers.append("access-control-expose-headers", "clockgrove-call-sequence");
  return response;
}

export function hostedGuests(db: VisitorSql, env: GuestEnvironment) {
  const { query } = db;
  const ledger = guestLedger(query, openGuestActions(db, now));
  let current:
    | { digest: string; issuer: ReturnType<ReturnType<typeof openGuestIssuer>["bind"]> }
    | undefined;
  return {
    ledger,
    async fetch(request: Request): Promise<Response> {
      const digest = request.headers.get(DIGEST_HEADER);
      const origin = env.RUNTIME_ORIGIN;
      if (!digest || !origin) return json({ error: "private-games-not-served" }, 404);
      let opened = current;
      if (opened?.digest !== digest) {
        const definition = await readGuestDefinition<PublishedVisitors>(env, digest);
        if (definition instanceof Response)
          return (await admitDeferred(request, env)) ?? definition;
        const { tenantId, worldId, timelineId } = definition.state;
        const scope = { tenantId, worldId, timelineId };
        const spaces = definition.policy.spaceDefinitions.map((space) => space.id);
        recordHome(query, { ...scope, spaceId: spaces[0]! });
        const issuer = openGuestIssuer({
          scope,
          spaces,
          policy: definition.policy,
          ledger,
          guest: { issuer: origin + "/private-games", audience: origin },
          issuers: JSON.parse(env.TRUSTED_ISSUERS ?? "[]"),
          keys: JSON.parse(env.TRUSTED_ISSUER_KEYS ?? "{}"),
          environment: env.PROVIDER_ENVIRONMENT ?? "",
        }).bind();
        current = opened = { digest, issuer };
      }
      const { verifier, fetch } = opened.issuer;
      return (
        (await admitDeferred(request, env, (token) => verifier.verifyToken(token))) ??
        fetch(request)
      );
    },
  };
}
