export { type PrivateGameBucket, privateGameDefinitionKey } from "./guest-shared.js";

// A deployed world's private games (issue 1691): the definition the deploy publishes to the world's
// assets bucket, played in one SQLite-backed Durable Object per definition digest. Guests need no
// PostgreSQL to play; the world's own trusted issuers still verify its players' tokens, and the
// personal-details judge's usage admission is asked of the world's PostgreSQL (issue 1939).

import type { PrivateGameDefinition } from "@clockgrove/simulator";
import { fromPlatform, now, toPlatform } from "./clock.js";

import type { EngineEnvironment } from "./engine-telemetry.js";
import {
  DIGEST_HEADER,
  type GuestEnvironment,
  type GuestLedger,
  readGuestDefinition,
} from "./guest-shared.js";
import type { PersonalDetailsPort } from "./personal-details.js";
import { type Intake, playerMediaAccess } from "./player-media-intake.js";
import {
  type GameMediaSettings,
  type PrivateGameMedia,
  privateGameMedia,
  sweepGameMedia,
} from "./private-game-media.js";
import { durableObjectGameSql, type GameStore, openGameStore } from "./private-game-store.js";
import { openPrivateGames, type RefereePort, type TalkPort } from "./private-games.js";
import { admitDeferred, type CallerVerifier } from "./request-admission.js";
import type { TrustedIssuerSetting } from "./trusted-issuers.js";

export interface PrivateGameEnvironment
  extends EngineEnvironment,
    GuestEnvironment,
    GameMediaSettings {}
const json = (value: unknown, status: number) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

type Served = {
  readonly digest: string;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly verify: CallerVerifier;
  readonly pause: (on: boolean) => void;
};

/**
 * One published definition's games, named by its digest. Its guest issuer is the world's origin and
 * signs with the store's own key, which never leaves its Durable Object's storage
 * (`PrivateGameDO` in cloudflare-entry.ts).
 */
export class PrivateGameHost {
  private served: Promise<Served | Response> | undefined;
  private opened: GameStore | undefined;
  /** The world the served definition's games belong to, once it has been read. */
  world:
    | { readonly tenantId: string; readonly worldId: string; readonly timelineId: string }
    | undefined;
  private readonly uploads: PrivateGameMedia | undefined;

  constructor(
    private readonly state: {
      readonly storage: Parameters<typeof durableObjectGameSql>[0] & {
        getAlarm(): Promise<number | null>;
        setAlarm(time: number): Promise<void>;
      };
    },
    private readonly environment: PrivateGameEnvironment,
    /**
     * The personal-details door for one published definition's games (issue 1939), composed by the
     * Worker; absent, nothing is judged.
     */
    private readonly personalDetails?: (
      definition: PrivateGameDefinition,
    ) => PersonalDetailsPort<{ readonly principalId: string }>,
    /**
     * Its characters' words for one published definition (issue 1925), composed by the Worker;
     * absent, or undefined with models off, a character answers the pack's line.
     */
    private readonly talk?: (definition: PrivateGameDefinition) => TalkPort | undefined,
    /**
     * Its referee for the player's own words (issue 1952), composed by the Worker; absent, or
     * undefined with models off, referee actions are refused `referee-off`.
     */
    private readonly referee?: (definition: PrivateGameDefinition) => RefereePort | undefined,
    private readonly factory?: import("./world-media.js").WorldMedia | undefined,
    private readonly mediaConnect?: Intake["connect"],
    checkSlot?: Intake["slot"],
    private readonly playerStay?: Parameters<typeof openPrivateGames>[0]["playerStay"],
    private readonly credentials?: () => Promise<GuestLedger>,
  ) {
    this.uploads = privateGameMedia(
      environment,
      mediaConnect && playerMediaAccess(environment, mediaConnect, checkSlot),
    );
  }

  private get store() {
    this.opened ??= openGameStore(durableObjectGameSql(this.state.storage), now);
    return this.opened;
  }

  /**
   * Earliest game expiry or pending deletion. Cleanup continues after uploads are disabled.
   */
  private due(): number | undefined {
    const expiry = this.store.expiry();
    const uploads =
      this.environment.ARTIFACTS_BUCKET && this.mediaConnect && this.store.media.next();
    return expiry === undefined || uploads === undefined
      ? (expiry ?? uploads)
      : Math.min(expiry, uploads);
  }

  /**
   * Keeps an alarm at the next work due, so expired games are retired, and their files erased, on
   * time even when no request reaches this definition's object again. An alarm already set no later
   * than that stands; one that fires early sets the next.
   */
  async schedule() {
    const next = this.due();
    if (next === undefined) return;
    const alarm = await this.state.storage.getAlarm();
    if (alarm === null || fromPlatform(alarm) > next)
      await this.state.storage.setAlarm(toPlatform(next));
  }

  /** Ends every long wait while the games move to another object, or lets them wait again. */
  async pause(on: boolean): Promise<void> {
    const served = await this.served?.catch(() => undefined);
    if (served !== undefined && !(served instanceof Response)) served.pause(on);
  }

  /**
   * A superseded definition's games still expire and erase their files.
   */
  async alarm(): Promise<void> {
    this.store.expiry();
    const bucket = this.environment.ARTIFACTS_BUCKET;
    if (bucket && this.mediaConnect)
      await sweepGameMedia(this.store, {
        bucket,
        connect: this.mediaConnect,
      });
    const next = this.due();
    if (next !== undefined) await this.state.storage.setAlarm(toPlatform(next));
  }

  private async open(digest: string): Promise<Served | Response> {
    const env = this.environment;
    const origin = env.RUNTIME_ORIGIN;
    const definition = await readGuestDefinition<PrivateGameDefinition>(env, digest);
    if (definition instanceof Response) return definition;
    if (!origin) return json({ error: "private-games-not-served" }, 404);
    // The definition's genesis state names the world this game is played in.
    const { tenantId, worldId, timelineId } = definition.state;
    this.world = { tenantId, worldId, timelineId };
    const games = openPrivateGames({
      scope: { tenantId, worldId, timelineId },
      spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
      definition,
      worldId,
      telemetry: env,
      store: this.store,
      ...(this.credentials && { ledger: await this.credentials() }),
      guest: { issuer: `${origin}/private-games`, audience: origin },
      issuers: env.TRUSTED_ISSUERS
        ? (JSON.parse(env.TRUSTED_ISSUERS) as TrustedIssuerSetting[])
        : [],
      keys: env.TRUSTED_ISSUER_KEYS
        ? (JSON.parse(env.TRUSTED_ISSUER_KEYS) as Record<string, string>)
        : {},
      environment: env.PROVIDER_ENVIRONMENT ?? "",
      playerMedia: this.uploads,
      registerPlay: async (destination) => {
        await this.mediaConnect?.((client) =>
          client.query("SELECT clockgrove.register_world_play($1,$2,$3)", [
            tenantId,
            destination,
            digest,
          ]),
        );
      },
      ...(this.playerStay && { playerStay: this.playerStay }),
      worldMedia: () => this.factory,
      ...(this.personalDetails ? { personalDetails: this.personalDetails(definition) } : {}),
    });
    // No identity links, owner inspection, live cave choices or hint judge are hosted: owner-only
    // routes answer 501.
    const { fetch, verifyToken } = games.bind(
      async () => undefined,
      undefined,
      undefined,
      this.referee?.(definition),
      undefined,
      this.talk?.(definition),
    );
    return { digest, fetch, verify: verifyToken, pause: games.pause };
  }

  async fetch(request: Request): Promise<Response> {
    // A request answered before its game's verifier is reached is charged to the client IP.
    const unserved = async (response: Response) =>
      (await admitDeferred(request, this.environment)) ?? response;
    const digest = request.headers.get(DIGEST_HEADER);
    if (!digest) return unserved(json({ error: "private-games-not-served" }, 404));
    this.served ??= this.open(digest);
    let served: Served | Response;
    try {
      served = await this.served;
    } catch (error) {
      this.served = undefined;
      const refused = await admitDeferred(request, this.environment);
      if (refused !== undefined) return refused;
      throw error;
    }
    if (served instanceof Response) {
      this.served = undefined;
      return unserved(served);
    }
    if (served.digest !== digest)
      return unserved(json({ error: "private-game-definition-mismatch" }, 503));
    // A guest's token is verified only here, so its request budget is spent here too.
    const refused = await admitDeferred(request, this.environment, served.verify);
    if (refused !== undefined) return refused;
    const response = await served.fetch(request);
    await this.schedule();
    return response;
  }
}
