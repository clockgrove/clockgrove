// A deployed world's private games (issue 1691): the definition the deploy publishes to the world's
// assets bucket, played in one SQLite-backed Durable Object per definition digest. Guests need no
// PostgreSQL; the world's own trusted issuers still verify its players' tokens.
import { DurableObject } from "cloudflare:workers";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import type { PrivateGameDefinition } from "@clockgrove/simulator";
import { clientOrigins, withCors } from "./cors.js";
import type { EngineEnvironment } from "./engine-telemetry.js";
import { durableObjectGameSql, openGameStore } from "./private-game-store.js";
import { openPrivateGames } from "./private-games.js";
import type { TrustedIssuerSetting } from "./trusted-issuers.js";

/** Where `scripts/ci/deploy.mjs` publishes the definition in `ASSETS_BUCKET`. */
export const PRIVATE_GAME_DEFINITION_KEY = "private-games/definition.json";
const DIGEST_HEADER = "clockgrove-private-game-digest";

export interface PrivateGameBucket {
  head(key: string): Promise<{ readonly etag: string } | null>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

interface PrivateGameNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface PrivateGameEnvironment extends EngineEnvironment {
  readonly RUNTIME_ORIGIN?: string;
  readonly ASSETS_BUCKET?: PrivateGameBucket;
  readonly PRIVATE_GAME_DO?: PrivateGameNamespace;
  readonly TRUSTED_ISSUERS?: string;
  readonly TRUSTED_ISSUER_KEYS?: string;
  readonly PROVIDER_ENVIRONMENT?: string;
  readonly CLIENT_ORIGINS?: string;
}

const json = (value: unknown, status: number) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

async function sha256Hex(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const isPrivateGamesRoute = (pathname: string) =>
  /^\/v1\/private-games(?:\/|$)/u.test(pathname);

// The isolate's last definition digest, by the object's etag: a request heads the object only.
let published: { readonly etag: string; readonly digest: string } | undefined;

async function definitionDigest(bucket: PrivateGameBucket) {
  const head = await bucket.head(PRIVATE_GAME_DEFINITION_KEY);
  if (!head) return undefined;
  if (published?.etag === head.etag) return published.digest;
  const object = await bucket.get(PRIVATE_GAME_DEFINITION_KEY);
  if (!object) return undefined;
  const digest = await sha256Hex(await object.arrayBuffer());
  published = { etag: head.etag, digest };
  return digest;
}

async function forward(request: Request, env: PrivateGameEnvironment) {
  const { PRIVATE_GAME_DO: namespace, RUNTIME_ORIGIN: origin, ASSETS_BUCKET: bucket } = env;
  const digest = namespace && origin && bucket && (await definitionDigest(bucket));
  if (!namespace || !digest) return json({ error: "private-games-not-served" }, 404);
  const headers = new Headers(request.headers);
  headers.set(DIGEST_HEADER, digest);
  return namespace.get(namespace.idFromName(digest)).fetch(new Request(request, { headers }));
}

/** `/v1/private-games*` on a deployed world, with the CORS the local world's entry gives it. */
export async function servePrivateGames(request: Request, env: PrivateGameEnvironment) {
  const response = await withCors(request, clientOrigins(env.CLIENT_ORIGINS), () =>
    forward(request, env),
  );
  if (response.headers.has("access-control-allow-headers"))
    response.headers.append("access-control-allow-headers", "clockgrove-call");
  if (response.headers.has("access-control-expose-headers"))
    response.headers.append("access-control-expose-headers", "clockgrove-call-sequence");
  return response;
}

type Served = { readonly digest: string; readonly fetch: (request: Request) => Promise<Response> };

/**
 * One published definition's games, named by its digest. Its guest issuer is the world's origin and
 * signs with the store's own key, which never leaves this object's storage.
 */
export class PrivateGameDO extends DurableObject<PrivateGameEnvironment> {
  private served: Promise<Served | Response> | undefined;

  constructor(
    private readonly state: { readonly storage: Parameters<typeof durableObjectGameSql>[0] },
    private readonly environment: PrivateGameEnvironment,
  ) {
    super(state, environment);
  }

  private async open(digest: string): Promise<Served | Response> {
    const env = this.environment;
    const origin = env.RUNTIME_ORIGIN;
    const object = await env.ASSETS_BUCKET?.get(PRIVATE_GAME_DEFINITION_KEY);
    if (!origin || !object) return json({ error: "private-games-not-served" }, 404);
    const bytes = await object.arrayBuffer();
    if ((await sha256Hex(bytes)) !== digest)
      return json({ error: "private-game-definition-mismatch" }, 503);
    const definition = decodeCanonicalNode(
      JSON.parse(new TextDecoder().decode(bytes)),
    ) as PrivateGameDefinition;
    // The definition's genesis state names the world this game is played in.
    const { tenantId, worldId, timelineId } = definition.state;
    const games = openPrivateGames({
      scope: { tenantId, worldId, timelineId },
      spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
      definition,
      worldId,
      telemetry: env,
      store: openGameStore(durableObjectGameSql(this.state.storage), Date.now),
      guest: { issuer: `${origin}/private-games`, audience: origin },
      issuers: env.TRUSTED_ISSUERS
        ? (JSON.parse(env.TRUSTED_ISSUERS) as TrustedIssuerSetting[])
        : [],
      keys: env.TRUSTED_ISSUER_KEYS
        ? (JSON.parse(env.TRUSTED_ISSUER_KEYS) as Record<string, string>)
        : {},
      environment: env.PROVIDER_ENVIRONMENT ?? "",
    });
    // No identity links and no owner inspection are hosted: owner-only routes answer 501.
    const { fetch } = games.bind(async () => undefined);
    return { digest, fetch };
  }

  async fetch(request: Request): Promise<Response> {
    const digest = request.headers.get(DIGEST_HEADER);
    if (!digest) return json({ error: "private-games-not-served" }, 404);
    this.served ??= this.open(digest);
    let served: Served | Response;
    try {
      served = await this.served;
    } catch (error) {
      this.served = undefined;
      throw error;
    }
    if (served instanceof Response) {
      this.served = undefined;
      return served;
    }
    if (served.digest !== digest) return json({ error: "private-game-definition-mismatch" }, 503);
    return served.fetch(request);
  }
}
