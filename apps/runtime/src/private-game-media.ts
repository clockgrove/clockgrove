import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  type BringingCap,
  type BringingPolicy,
  CLIENT_PRESENTS,
  capBringing,
  decodeBringingCap,
  exactKeys,
  literal,
  literalVersion,
  type MediaKind,
  mediaEntitlements,
  string,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { broughtObjectId } from "@clockgrove/kernel";
import { sha256Hex } from "@clockgrove/persistence";
import { type GameEvent, type GameRows, ownJournal } from "@clockgrove/simulator";
import {
  answerMedia,
  checkPlayerMedia,
  decodeMediaRequest,
  findersNotice,
  MEDIA_ROUTES,
  type MediaAnswer,
  type MediaPath,
  type MediaRoute,
  type MediaWorld,
  mediaFile,
  mediaOpening,
  NOT_OPENED,
  type Openable,
  ownMedia,
  type PlayerMediaAccess,
  type PlayerMediaEnvironment,
  refusedUpload,
  type SentFile,
} from "./player-media-intake.js";
import { playerMediaStore } from "./player-media-store.js";
import { everBrought, gameSender } from "./private-game-media-store.js";
import type { GameStore } from "./private-game-store.js";
import type { RuntimeScope } from "./types.js";
import { worldMediaStore } from "./world-media-store.js";

export interface GameMediaSettings extends PlayerMediaEnvironment {
  readonly BRING_MEDIA?: string;
}

/** The world's uploads as its private games use it, with the deployment's cap on what may be brought. */
export interface PrivateGameMedia extends PlayerMediaAccess {
  readonly cap: BringingCap | undefined;
}

export function privateGameMedia(
  env: GameMediaSettings,
  access: PlayerMediaAccess | undefined,
): PrivateGameMedia | undefined {
  if (!access) return undefined;
  let cap: BringingCap | undefined;
  if (env.BRING_MEDIA)
    try {
      cap = decodeBringingCap(JSON.parse(env.BRING_MEDIA), "BRING_MEDIA");
    } catch {
      // An unreadable cap lets nothing in, as in the shared world.
      cap = { level: "off" };
    }
  return { ...access, cap };
}

const MEDIA_PATH = /^\/v1\/private-games\/([a-f0-9-]{36})\/media\/([a-z-]+)$/u;

/** The game and media route a path names, or undefined. */
export function gameMediaRoute(path: string) {
  const [, gameId, name] = MEDIA_PATH.exec(path) ?? [];
  const route: "settings" | "appeal" | "appeal-status" | MediaPath | undefined =
    name === "settings" || name === "appeal" || name === "appeal-status"
      ? name
      : MEDIA_ROUTES[`/v1/runtime/media/${name}`];
  return gameId && route ? { gameId, route } : undefined;
}

/**
 * All the words of `thing`, which the player's own last act showed or played, and what they may open
 * of it: the shared world's rule, with that act in place of its event. A brought one named by its
 * `mediaId` gives its words for any play of the player's own, and its file only for the last act.
 * `file` answers the file itself, also of the caller's own `item`. An item deleted since opens for
 * nobody.
 */
export async function openGameMedia(
  route: "open" | "file",
  {
    uploads,
    store,
    world,
    allowed,
    granted,
    authored,
    bringing,
    fresh,
  }: {
    readonly uploads: PrivateGameMedia | undefined;
    readonly store: GameStore;
    readonly world: MediaWorld;
    readonly allowed: readonly MediaKind[];
    readonly granted: readonly MediaKind[] | undefined;
    /** What the pack's author gave a thing. */
    readonly authored: (thing: string) => Pick<Openable, "words" | "assetId" | "carried">;
    /** The pack's bringing rules; undefined where the game's own rules take nothing. */
    readonly bringing: BringingPolicy | undefined;
    /** Whether `pass`, which a play's answer gave this player for `thing`, is still in its time. */
    readonly fresh: (pass: string, thing: string) => Promise<boolean>;
  },
  body: Record<string, unknown>,
  { gameId, viewer }: Pick<GameMediaCaller, "gameId" | "viewer">,
): Promise<MediaAnswer | Response> {
  const byItem = route === "file" && "item" in body;
  exactKeys(
    body,
    ["version", byItem ? "item" : "thing"],
    byItem ? ["presents"] : ["presents", "pass"],
    "media",
  );
  literalVersion(body.version, 1, "media.version");
  const presents =
    body.presents === undefined
      ? "text"
      : literal(body.presents, CLIENT_PRESENTS, "media.presents");
  const sender = gameSender(gameId, viewer);
  const gates = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
  const answer = async (opened: Openable) =>
    route === "file" && uploads
      ? mediaFile(opened, gates, uploads, world, sender)
      : { status: 200, body: { ...mediaOpening(opened, gates, uploads) } };
  const refused: MediaAnswer = { status: 404, body: { ...NOT_OPENED } };
  if (byItem) {
    const items = store.media.items(gameId, viewer, world);
    const own = await ownMedia(
      { items: (operation) => operation(items) },
      {} as RuntimeAuthorizationContext,
      world as RuntimeScope,
      string(body.item, "media.item"),
    );
    return own ? answer(own) : refused;
  }
  const thing = string(body.thing, "media.thing");
  const pass = body.pass === undefined ? undefined : string(body.pass, "media.pass");
  const { entries } = ownJournal(store.peek(gameId, viewer) ?? [], viewer);
  const last = entries.findLast(({ entry }) => entry.kind === "action" || entry.kind === "undo");
  // The last act by any of its names; an earlier play only by the item, which is no other thing.
  const played = entries.findLast(
    (one) =>
      one.entry.kind === "action" &&
      one.entry.event.kind === "played" &&
      "objectId" in one.entry.event &&
      (one.entry.event.mediaId === thing ||
        (one === last &&
          (one.entry.event.objectId === thing ||
            ("objectId" in one.entry.action && one.entry.action.objectId === thing)))),
  );
  const entry = played?.entry;
  if (entry?.kind !== "action" || entry.event.kind !== "played" || !("objectId" in entry.event))
    return refused;
  const { objectId, medium, mediaId } = entry.event;
  const named = "objectId" in entry.action ? String(entry.action.objectId) : objectId;
  const late = played !== last || pass === undefined || !(await fresh(pass, named));
  const notice =
    uploads && (await findersNotice(bringing && capBringing(bringing, uploads.cap), true));
  const words = mediaId === undefined ? undefined : store.media.words(gameId, mediaId);
  if (mediaId !== undefined && words === undefined) return refused;
  const opened =
    mediaId === undefined || words === undefined
      ? authored(objectId)
      : { words, ...(store.media.opens(gameId, viewer, mediaId, notice) && { mediaId }) };
  return answer({ kind: medium, late, ...opened });
}

/** One caller of one game's media routes. */
export interface GameMediaCaller {
  readonly gameId: string;
  readonly viewer: string;
  /** Whether they own the world: then they may delete what anyone brought. */
  readonly owner: boolean;
}

/**
 * One media route for a player of the game, or an erase by the world's owner. `body` is the shared
 * world's request without its scope: a game has only one. `withdraw` takes a brought thing out of
 * the saved game, in the transaction that erases its words.
 */
export async function answerGameMedia(
  {
    uploads,
    store,
    scope,
    policy,
    withdraw,
  }: {
    readonly uploads: PrivateGameMedia;
    readonly store: GameStore;
    readonly scope: RuntimeScope;
    /** The pack's bringing rules; undefined where the game's own rules take nothing. */
    readonly policy: BringingPolicy | undefined;
    readonly withdraw: (
      journal: GameEvent[],
      thing: string,
      by: "bringer" | "owner",
    ) => { turns: number; journal: GameEvent[]; rows: GameRows } | undefined;
  },
  route: MediaRoute | "appeal" | "appeal-status",
  body: Record<string, unknown>,
  { gameId, viewer, owner }: GameMediaCaller,
  file?: SentFile,
): Promise<MediaAnswer> {
  const { tenantId, worldId } = scope;
  const world: MediaWorld = { tenantId, worldId };
  const input = decodeMediaRequest(route, { ...body, ...scope });
  if (route === "appeal" || route === "appeal-status") {
    const status = await playerMediaStore(
      uploads.intake.connect,
      world,
      uploads.intake.allowanceMicrousd,
    ).appeal(input.appealToken!, gameSender(gameId, viewer), route === "appeal");
    return status
      ? { status: 200, body: { status } }
      : { status: 404, body: { error: "media_appeal_not_found" } };
  }
  const { media } = store;
  const items = media.items(gameId, viewer, world);
  const records = media.uploads(gameId, viewer);
  const deletable = (key: string) => {
    const found = media.holder(gameId, key);
    if (!found) return undefined;
    const deletesAs: "bringer" | "owner" | undefined =
      found.viewer === viewer ? "bringer" : owner ? "owner" : undefined;
    return deletesAs === undefined ? undefined : { ...found, deletesAs };
  };
  let admitted: NonNullable<ReturnType<typeof deletable>> | undefined;
  const { cap, ...access } = uploads;
  const context = { principalId: gameSender(gameId, viewer) } as TrustedExecutionContext;
  const answer = await answerMedia(
    {
      ...access,
      expires: true,
      async take(input) {
        const { intake } = access;
        const { sender, kind, mode, upload, authorization } = input;
        const account = playerMediaStore(intake.connect, world, intake.allowanceMicrousd);
        const item = await account.begin(sender, kind, mode, intake.limitMicrousd);
        const refuse = (category: string) =>
          records.answer(authorization, scope, upload, refusedUpload(category));
        if (!item) {
          await refuse("budget");
          return {};
        }
        const result = await checkPlayerMedia(intake, input, account, item);
        if (result.status === "refused") {
          const outcome = refusedUpload(result.category);
          const appealable =
            kind === "sound" && !["too-large", "budget", "busy"].includes(outcome.outcome);
          const finished = await account.finish(item, sender, result.cost, {
            result: "refused",
            reason: outcome.outcome,
            appealable,
          });
          await refuse(result.category);
          return finished && appealable ? { appealToken: item } : {};
        }
        const current = await input.current();
        const keep = current?.keep === "file" && input.keep === "file" ? "file" : "words";
        // A crash after PostgreSQL commits but before SQLite publishes the item leaves cleanup due.
        media.reserve(item, gameId, viewer, world);
        const finished = await account.finish(item, sender, result.cost, {
          result: keep,
          async record(_client, key) {
            if (!current) return "discard";
            if (keep === "file")
              await intake.bucket.put(key, result.bytes, {
                sha256: await sha256Hex(result.bytes),
                httpMetadata: { contentType: result.contentType },
              });
            return undefined;
          },
        });
        if (!current || !finished) {
          await records.answer(authorization, scope, upload, {
            state: "refused",
            outcome: "not-allowed",
          });
          return {};
        }
        media.finish(
          gameId,
          viewer,
          upload,
          world,
          { item, kind, words: result.words, keep },
          current.limits,
        );
        return {};
      },
      mode: async () => "invited",
      bringing: async () => policy && capBringing(policy, cap),
      items: (operation) => operation(items),
      uploads: (operation) => operation(records),
      brought: {
        async find(_authorization, _asked, key) {
          const found = deletable(key);
          return (
            found && {
              item: found.item,
              thing: found.thing,
              sender: gameSender(gameId, found.viewer),
              held: found.held,
              here: false,
              elsewhere: false,
              deletesAs: found.deletesAs,
            }
          );
        },
        async begin(_authorization, _asked, item) {
          admitted = deletable(item);
          return admitted !== undefined;
        },
        async forget(_authorization, _asked, item, own) {
          const target = admitted ?? (own && { item, kind: own.kind, viewer });
          if (!target) return undefined;
          const deletesAs = admitted?.deletesAs ?? "bringer";
          const thing = broughtObjectId(item);
          let brought = false;
          store.eraseMedia(gameId, target, world, (journal) => {
            brought = everBrought(journal, item);
            return brought ? withdraw(journal, thing, deletesAs) : undefined;
          });
          if (!brought) return undefined;
          await worldMediaStore(
            uploads.intake.connect,
            world,
            uploads.intake.allowanceMicrousd,
          ).eraseThing(thing);
          const sender = gameSender(gameId, target.viewer);
          return { item, thing, sender, held: false, here: false, elsewhere: false, deletesAs };
        },
      },
    },
    route,
    input,
    context,
    {} as RuntimeAuthorizationContext,
    file,
  );
  if (route === "erase") await sweepGameMedia(store, uploads.intake);
  return answer;
}

export type GameCleanup = Pick<PlayerMediaAccess["intake"], "connect" | "bucket">;
// The game retains its removal until storage confirms deletion. The world also
// records the removal in PostgreSQL, so losing the game cannot lose the retry.
export async function sweepGameMedia(store: GameStore, intake: GameCleanup) {
  for (const job of store.media.due(20)) {
    try {
      await worldMediaStore(intake.connect, job.world, 0).eraseThing(broughtObjectId(job.item));
      await playerMediaStore(intake.connect, job.world, 0).drop(job.item, job.sender);
      await intake.bucket.delete("player-media/" + job.item);
      store.media.done(job);
    } catch {
      store.media.retry(job);
      console.error(JSON.stringify({ event: "player-media-removal-pending", job: job.item }));
    }
  }
}
