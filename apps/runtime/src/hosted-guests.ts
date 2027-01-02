// The Worker publishes one visitor policy with each definition. Credentials belong to
// the installation across those definitions, including when a deployment rolls back.
import { now } from "./clock.js";
import { clientOrigins, withCors } from "./cors.js";
import { openGuestActions, type VisitorSql } from "./guest-actions.js";
import { openGuestIssuer } from "./guest-shared.js";
import {
  DIGEST_HEADER,
  type GuestEnvironment,
  guestLedger,
  readGuestDefinition,
  recordHome,
} from "./living-guests.js";
import { admitDeferred } from "./request-admission.js";
import { type VisitorBindings, visitorRequests } from "./visitor-requests.js";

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

export const isVisitorRoute = (pathname: string) => /^\/v1\/guests(?:\/|$)/u.test(pathname);

async function forward(request: Request, env: GuestEnvironment, stub: VisitorStub | undefined) {
  const { RUNTIME_ORIGIN: origin, ASSETS_BUCKET: bucket, GUEST_DEFINITION: digest } = env;
  if (!stub || !origin || !bucket || !digest || !DIGEST.test(digest))
    return (await admitDeferred(request, env)) ?? json({ error: "guests-not-served" }, 404);
  const headers = new Headers(request.headers);
  headers.set(DIGEST_HEADER, digest);
  return stub(GUEST_OWNER).fetch(new Request(request, { headers }));
}

/** `/v1/guests*` on a deployed world, with the CORS the local world's entry gives it. */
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

export function hostedGuests(
  db: VisitorSql,
  env: GuestEnvironment,
  bindings: (digest: string) => VisitorBindings = () => ({}),
) {
  const { query } = db;
  const ledger = guestLedger(query, openGuestActions(db, now));
  let current: { digest: string; issuer: ReturnType<typeof visitorRequests> } | undefined;
  return {
    ledger,
    async fetch(request: Request): Promise<Response> {
      const digest = request.headers.get(DIGEST_HEADER);
      const origin = env.RUNTIME_ORIGIN;
      if (!digest || !origin) return json({ error: "guests-not-served" }, 404);
      let opened = current;
      if (opened?.digest !== digest) {
        const definition = await readGuestDefinition<PublishedVisitors>(env, digest);
        if (definition instanceof Response)
          return (await admitDeferred(request, env)) ?? definition;
        const { tenantId, worldId, timelineId } = definition.state;
        const scope = { tenantId, worldId, timelineId };
        const spaces = definition.policy.spaceDefinitions.map((space) => space.id);
        recordHome(query, { ...scope, spaceId: spaces[0]! });
        const authority = openGuestIssuer({
          now,
          scope,
          spaces,
          policy: definition.policy,
          media: env.WORLD_MEDIA ? JSON.parse(env.WORLD_MEDIA) : undefined,
          ledger,
          guest: { issuer: `${origin}/private-games`, audience: origin },
          issuers: JSON.parse(env.TRUSTED_ISSUERS ?? "[]"),
          keys: JSON.parse(env.TRUSTED_ISSUER_KEYS ?? "{}"),
          environment: env.PROVIDER_ENVIRONMENT ?? "",
        });
        const issuer = visitorRequests(db, now, authority, bindings(digest), ledger, definition);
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
