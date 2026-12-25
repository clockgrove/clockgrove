// Photos and recordings brought into private games (issue 1930): the media desk's world routes
// (media-desk.ts) over one game's own items and tickets, and the desk work a game leaves behind.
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
import { type GameEvent, type GameRows, ownJournal } from "@clockgrove/simulator";
import {
  answerMedia,
  type DeskAccess,
  decodeMediaRequest,
  deskErase,
  deskMissing,
  deskPageAnswer,
  findersNotice,
  MEDIA_ROUTES,
  type MediaAnswer,
  type MediaDeskService,
  type MediaRoute,
  type MediaWorld,
  mediaDeskConfig,
  mediaDeskFetch,
  mediaDeskSigner,
  mediaFile,
  mediaOpening,
  NOT_OPENED,
  type Openable,
  ownMedia,
} from "./media-desk.js";
import { deskSender, everBrought, type MediaDeskJob } from "./private-game-media-store.js";
import type { GameStore } from "./private-game-store.js";
import type { RuntimeScope } from "./types.js";

/** The deployment's media desk settings, which the shared world reads too. */
export interface MediaDeskSettings {
  readonly MEDIA_DESK?: string;
  readonly MEDIA_DESK_SIGNING_JWK?: string;
  readonly MEDIA_DESK_SERVICE?: MediaDeskService;
  readonly BRING_MEDIA?: string;
  readonly RUNTIME_ORIGIN?: string;
}

/** The world's desk as its private games use it, with the deployment's cap on what may be brought. */
export interface PrivateGameDesk extends DeskAccess {
  readonly cap: BringingCap | undefined;
}

/** The desk the settings turn on; undefined when it is off or they can't be read. */
export function privateGameDesk(env: MediaDeskSettings): PrivateGameDesk | undefined {
  const config = mediaDeskConfig(env.MEDIA_DESK, env.MEDIA_DESK_SIGNING_JWK);
  if (config === undefined || config === "invalid") return undefined;
  let cap: BringingCap | undefined;
  if (env.BRING_MEDIA)
    try {
      cap = decodeBringingCap(JSON.parse(env.BRING_MEDIA), "BRING_MEDIA");
    } catch {
      // An unreadable cap lets nothing in, as in the shared world.
      cap = { level: "off" };
    }
  return {
    url: config.url,
    signer: mediaDeskSigner(config, env.RUNTIME_ORIGIN ?? "clockgrove-local"),
    fetch: mediaDeskFetch(env.MEDIA_DESK_SERVICE),
    cap,
  };
}

const MEDIA_PATH = /^\/v1\/private-games\/([a-f0-9-]{36})\/media\/([a-z]+)$/u;

/** The game and media route a path names, or undefined. */
export function gameMediaRoute(path: string) {
  const [, gameId, name] = MEDIA_PATH.exec(path) ?? [];
  const route = MEDIA_ROUTES[`/v1/runtime/media/${name}`];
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
    desk,
    store,
    world,
    allowed,
    granted,
    authored,
    bringing,
    fresh,
  }: {
    readonly desk: PrivateGameDesk | undefined;
    readonly store: GameStore;
    readonly world: MediaWorld;
    readonly allowed: readonly MediaKind[];
    readonly granted: readonly MediaKind[] | undefined;
    /** The words and asset the pack's author gave a thing. */
    readonly authored: (thing: string) => { words: string; assetId?: string | undefined };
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
  const sender = deskSender(gameId, viewer);
  const gates = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
  const answer = async (opened: Openable) =>
    route === "file" && desk
      ? mediaFile(opened, gates, desk, world, sender)
      : { status: 200, body: { ...mediaOpening(opened, gates, desk) } };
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
  const notice = desk && (await findersNotice(bringing && capBringing(bringing, desk.cap), true));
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
    desk,
    store,
    scope,
    policy,
    withdraw,
  }: {
    readonly desk: PrivateGameDesk;
    readonly store: GameStore;
    readonly scope: RuntimeScope;
    /** The pack's bringing rules; undefined where the game's own rules take nothing. */
    readonly policy: BringingPolicy | undefined;
    readonly withdraw: (
      journal: GameEvent[],
      thing: string,
      by: "bringer" | "owner" | "desk",
    ) => { turns: number; journal: GameEvent[]; rows: GameRows } | undefined;
  },
  route: MediaRoute,
  body: Record<string, unknown>,
  { gameId, viewer, owner }: GameMediaCaller,
): Promise<MediaAnswer> {
  const { tenantId, worldId } = scope;
  const world: MediaWorld = { tenantId, worldId };
  const input = decodeMediaRequest(route, { ...body, ...scope });
  const { media } = store;
  const items = media.items(gameId, viewer, world);
  const tickets = media.tickets(gameId, viewer, world);
  // One rule for the whole deletion, decided from the item before the desk is asked: its bringer or
  // the world's owner. What they are admitted to, they finish.
  const deletable = (key: string) => {
    const found = media.holder(gameId, key);
    if (!found) return undefined;
    const deletesAs: "bringer" | "owner" | undefined =
      found.viewer === viewer ? "bringer" : owner ? "owner" : undefined;
    return deletesAs === undefined ? undefined : { ...found, deletesAs };
  };
  let admitted: NonNullable<ReturnType<typeof deletable>> | undefined;
  const { cap, ...access } = desk;
  const context = { principalId: deskSender(gameId, viewer) } as TrustedExecutionContext;
  return answerMedia(
    {
      ...access,
      expires: true,
      mode: async () => "invited",
      bringing: async () => policy && capBringing(policy, cap),
      items: (operation) => operation(items),
      tickets: (operation) => operation(tickets),
      brought: {
        async find(_authorization, _asked, key) {
          const found = deletable(key);
          return (
            found && {
              item: found.item,
              thing: found.thing,
              sender: deskSender(gameId, found.viewer),
              held: found.held,
              here: false,
              elsewhere: false,
              deletesAs: found.deletesAs,
            }
          );
        },
        async begin(_authorization, _asked, item) {
          admitted = deletable(item);
          // The desk's receipt alone proves an item the game never kept to be the caller's: the one
          // an erase names, or the one another route is about.
          return admitted !== undefined || route !== "erase" || input.receipt !== undefined;
        },
        async forget(_authorization, _asked, item, own) {
          const target = admitted ?? (own && { item, kind: own.kind, viewer });
          if (!target) return undefined;
          // Whoever proved the item theirs by its receipt is its bringer, also of one they registered
          // and brought while the desk was asked: the journal in this transaction says if they did.
          const deletesAs = admitted?.deletesAs ?? "bringer";
          const thing = broughtObjectId(item);
          let brought = false;
          store.eraseMedia(gameId, target, world, (journal) => {
            brought = everBrought(journal, item);
            return brought ? withdraw(journal, thing, deletesAs) : undefined;
          });
          if (!brought) return undefined;
          const sender = deskSender(gameId, target.viewer);
          return { item, thing, sender, held: false, here: false, elsewhere: false, deletesAs };
        },
      },
    },
    route,
    input,
    context,
    {} as RuntimeAuthorizationContext,
  );
}

// Decision: one sweep asks the desk for at most this many things, one after another, so an alarm
// ends in time; what is left is due at once and the next sweep takes it.
const SWEEP = 20;

// Decision: comparing is cheap for the desk, so a sweep takes more items of it.
const COMPARED = 200;

/** Forgets an item the desk no longer keeps and takes out what it became; false if that must wait. */
export type ForgetGone = (job: MediaDeskJob) => boolean;

/**
 * Does the desk work that is due: erases the files of expired games, looks up uploads nobody
 * collected so that they are erased too, and compares what the games keep with what the desk does,
 * to delete what it no longer has. What the desk doesn't confirm is asked again later.
 */
export async function sweepMediaDesk(
  store: GameStore,
  desk: DeskAccess,
  forget?: ForgetGone,
): Promise<void> {
  await compareWithDesk(store, desk);
  for (const job of store.media.due(SWEEP)) await finishDeskJob(store, desk, job, forget);
}

/** Does one thing at the desk, or leaves it for later; true once it is done. */
export async function finishDeskJob(
  store: GameStore,
  desk: DeskAccess,
  job: MediaDeskJob,
  forget?: ForgetGone,
): Promise<boolean> {
  const done = await settled(store, desk, job, forget).catch(() => false);
  if (done) store.media.done(job);
  else store.media.retry(job);
  return done;
}

async function compareWithDesk(store: GameStore, desk: DeskAccess): Promise<void> {
  const due = store.media.toCompare(COMPARED);
  for (const [, kept] of Map.groupBy(due, ({ world }) => JSON.stringify(world))) {
    const items = kept.map(({ item }) => item);
    const missing = await deskMissing(desk, kept[0]!.world, items);
    // No answer says nothing about any item.
    if (missing === undefined) return;
    for (const one of kept) store.media.compared(one, missing.includes(one.item));
  }
}

async function settled(
  store: GameStore,
  desk: DeskAccess,
  job: MediaDeskJob,
  forget?: ForgetGone,
): Promise<boolean> {
  const { gameId, viewer, world, subject } = job;
  const sender = deskSender(gameId, viewer);
  if (job.kind === "erase") return deskErase(desk, world, sender, subject);
  // Whatever the desk still has goes first, a page upload's kept answer included.
  if (job.kind === "gone") {
    if (!(await deskErase(desk, world, sender, subject))) return false;
    if (forget) return forget(job);
    const held = store.media.holder(gameId, subject);
    // The game went, and its media with it.
    if (!held) return true;
    // Without the game's definition its words go now, and what it became when that can be read.
    store.eraseMedia(gameId, held, world, () => undefined);
    return false;
  }
  const answer = await deskPageAnswer(desk, world, sender, subject);
  if (answer === undefined) return false;
  // `waiting` is no sign that nothing was sent: a file sent straight to the desk has no answer kept,
  // and a page's answer is kept a day. The desk still says which item the ticket gives.
  if (answer.status !== "refused") store.media.abandon(job, answer.item);
  return true;
}
