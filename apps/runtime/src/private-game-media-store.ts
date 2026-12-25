// What the games' SQLite store keeps of photos and recordings brought into private games (issue
// 1930): each player's yes and tickets, each item's kind and words, and the desk work still to do.
// The first three belong to a game and go with it; a desk erase outlives it until the desk confirms.
import { broughtObjectId } from "@clockgrove/kernel";
import type { GameEvent } from "@clockgrove/simulator";
import {
  answerTicket,
  FINISHED_TICKETS_KEPT,
  type MediaItem,
  type MediaItemState,
  type MediaItems,
  type MediaKind,
  type MediaReceipt,
  type MediaTicketRow,
  type MediaTickets,
  type MediaWorld,
} from "./media-desk.js";
import type { GameSql, SqlValue } from "./private-game-store.js";

type Row = Record<string, SqlValue>;

/** The desk's name for a player of one game, so no other game's receipt or item is ever theirs. */
export const deskSender = (gameId: string, viewer: string) => `game:${gameId}:${viewer}`;
/** The game and player a `deskSender` names; undefined for a sender of the shared world. */
export function gameSender(sender: string) {
  const [, gameId, viewer] = /^game:([0-9a-f-]{36}):(.+)$/u.exec(sender) ?? [];
  return gameId && viewer ? { gameId, viewer } : undefined;
}

// Decision: a player has nearly the day the desk keeps an upload page's answer to collect what they
// sent. An upload nobody collected is then looked up by its ticket, now or however much later the
// desk is reached, and erased.
const UNCOLLECTED_MS = 23 * 60 * 60 * 1000;
const FIRST_RETRY_MS = 60 * 1000;
const LAST_RETRY_MS = 24 * 60 * 60 * 1000;
/** What a deleted item's words leave behind in what a player's app reported of its model calls. */
const ERASED_INPUT = "erased";

// As the shared world compares (28_media_desk_gone.sql): hourly, and soon after a first miss.
const COMPARE_MS = 60 * 60 * 1000;
const COMPARE_AGAIN_MS = 10 * 60 * 1000;
const COMPARE_AT = `coalesce(compared_at, recorded_at)
  + CASE WHEN missing = 1 THEN ${COMPARE_AGAIN_MS} ELSE ${COMPARE_MS} END`;
const COMPARED = "game_media LEFT JOIN game_media_compared USING (game_id, item)";

/**
 * One thing left to do at the desk: erase an item, look up an upload nobody collected, or finish
 * deleting an item the desk no longer keeps.
 */
export interface MediaDeskJob {
  readonly id: number;
  readonly kind: "erase" | "collect" | "gone";
  /** The desk's item id to erase or that it no longer keeps, or the ticket id to look up. */
  readonly subject: string;
  readonly gameId: string;
  readonly viewer: string;
  readonly world: MediaWorld;
  /** The kind the ticket to look up is for. */
  readonly media: MediaKind | null;
}

export type GameMediaStore = ReturnType<typeof openGameMediaStore>;

export function openGameMediaStore(
  db: GameSql,
  now: () => number,
  /** Runs one transaction, with expired games retired first. */
  access: <T>(run: (time: number) => T) => T,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS game_media_consents (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      viewer TEXT NOT NULL, notice TEXT NOT NULL, PRIMARY KEY (game_id, viewer)
    ) STRICT;
    -- Whose yes is to a notice that says finders can open their files.
    CREATE TABLE IF NOT EXISTS game_media_findable (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      viewer TEXT NOT NULL, PRIMARY KEY (game_id, viewer)
    ) STRICT;
    -- When each player last showed or played something.
    CREATE TABLE IF NOT EXISTS game_media_plays (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      viewer TEXT NOT NULL, played_at INTEGER NOT NULL, PRIMARY KEY (game_id, viewer)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_media_tickets (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      id TEXT NOT NULL, viewer TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
      outcome TEXT, item TEXT, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_media (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      item TEXT NOT NULL, viewer TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
      words TEXT, recorded_at INTEGER NOT NULL, tenant_id TEXT NOT NULL, world_id TEXT NOT NULL,
      -- When it was first shown or played, so that others than its bringer may have its words, and,
      -- once erased, the last call made before that.
      shown_at INTEGER, erased_through INTEGER,
      PRIMARY KEY (game_id, item), CHECK ((state = 'erased') = (words IS NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS served_definition (
      only INTEGER PRIMARY KEY CHECK (only = 1), digest TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_media_compared (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      item TEXT NOT NULL, compared_at INTEGER NOT NULL, missing INTEGER NOT NULL,
      PRIMARY KEY (game_id, item)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS media_desk_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, subject TEXT NOT NULL,
      game_id TEXT NOT NULL, viewer TEXT NOT NULL, tenant_id TEXT NOT NULL, world_id TEXT NOT NULL,
      attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, media TEXT, UNIQUE (kind, subject)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS media_desk_jobs_next ON media_desk_jobs(next_at);
    -- A game that goes leaves each file the desk still keeps for it to be erased, due at once, in
    -- the transaction that deletes it.
    CREATE TRIGGER IF NOT EXISTS games_leave_media BEFORE DELETE ON games BEGIN
      INSERT OR IGNORE INTO media_desk_jobs
          (kind, subject, game_id, viewer, tenant_id, world_id, attempts, next_at)
        SELECT 'erase', item, game_id, viewer, tenant_id, world_id, 0, 0 FROM game_media
        WHERE game_id = OLD.id AND state = 'kept';
    END;
  `);
  const first = (sql: string, ...params: SqlValue[]): Row | undefined =>
    db.query(sql, ...params)[0];
  const hasGame = (id: string) =>
    first("SELECT 1 AS hit FROM games WHERE id = ?", id) !== undefined;
  const row = (id: string, item: string) =>
    first("SELECT * FROM game_media WHERE game_id = ? AND item = ?", id, item);
  function queue(
    kind: MediaDeskJob["kind"],
    subject: string,
    { gameId, viewer, world }: Pick<MediaDeskJob, "gameId" | "viewer" | "world">,
    at: number,
    media: MediaKind | null = null,
  ) {
    db.query(
      `INSERT OR IGNORE INTO media_desk_jobs
         (kind, subject, game_id, viewer, tenant_id, world_id, attempts, next_at, media)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      kind,
      subject,
      gameId,
      viewer,
      world.tenantId,
      world.worldId,
      at,
      media,
    );
  }
  const jobOf = (job: Row): MediaDeskJob => ({
    id: Number(job.id),
    kind: job.kind as MediaDeskJob["kind"],
    subject: String(job.subject),
    gameId: String(job.game_id),
    viewer: String(job.viewer),
    world: { tenantId: String(job.tenant_id), worldId: String(job.world_id) },
    media: job.media as MediaKind | null,
  });
  const compared = (kept: { gameId: string; item: string }, missing: boolean, time: number) =>
    db.query(
      "INSERT OR REPLACE INTO game_media_compared VALUES (?, ?, ?, ?)",
      kept.gameId,
      kept.item,
      time,
      missing ? 1 : 0,
    );
  const ticketRow = (found: Row): MediaTicketRow => ({
    ticketId: String(found.id),
    kind: found.kind as MediaKind,
    state: found.state as MediaTicketRow["state"],
    ...(found.outcome !== null && { outcome: String(found.outcome) }),
    ...(found.item !== null && { item: String(found.item) }),
    expired: found.state === "checking" && Number(found.expires_at) <= now(),
  });
  const ticket = (id: string, viewer: string, ticketId: string) =>
    first(
      "SELECT * FROM game_media_tickets WHERE game_id = ? AND viewer = ? AND id = ?",
      id,
      viewer,
      ticketId,
    );
  /**
   * Why a kind has no room, counted as the shared world counts: items still kept and tickets still
   * being checked, `own` ticket's place being the one a new item takes.
   */
  function noRoom(
    id: string,
    viewer: string,
    kind: MediaKind,
    limits: { readonly perVisitor: number; readonly worldTotal: number },
    time: number,
    own = "",
  ) {
    const used = first(
      `SELECT count(*) AS everyone, count(*) FILTER (WHERE viewer = ?) AS mine FROM (
         SELECT viewer FROM game_media WHERE game_id = ? AND kind = ? AND state <> 'erased'
         UNION ALL
         SELECT viewer FROM game_media_tickets WHERE game_id = ? AND kind = ? AND id <> ?
           AND state = 'checking' AND expires_at > ?)`,
      viewer,
      id,
      kind,
      id,
      kind,
      own,
      time,
    );
    if (Number(used?.mine) >= limits.perVisitor) return "player_limit";
    if (Number(used?.everyone) >= limits.worldTotal) return "world_limit";
    return undefined;
  }
  /**
   * Leaves only the marker of an item, and erases each reported model input that may quote it: its
   * bringer's since it was recorded, and anyone's since it was first shown. An item already erased
   * stays as that erase left it: nothing reported of a later call can hold its words.
   */
  function eraseWords(
    id: string,
    viewer: string,
    world: MediaWorld,
    { item, kind }: Pick<MediaReceipt, "item" | "kind">,
    time: number,
  ) {
    const kept = row(id, item);
    if (!hasGame(id) || kept?.state === "erased") return;
    const bringer = String(kept?.viewer ?? viewer);
    const through =
      first("SELECT max(sequence) AS last FROM game_calls WHERE game_id = ?", id)?.last ?? 0;
    db.query(
      `INSERT INTO game_media VALUES (?, ?, ?, ?, 'erased', NULL, ?, ?, ?, NULL, ?)
       ON CONFLICT (game_id, item) DO UPDATE SET state = 'erased', words = NULL,
         erased_through = excluded.erased_through`,
      id,
      item,
      bringer,
      kind,
      time,
      world.tenantId,
      world.worldId,
      through,
    );
    const reported = db.query(
      `SELECT sequence, completion FROM game_calls JOIN game_call_viewers USING (game_id, sequence)
       WHERE game_id = ? AND completion IS NOT NULL
         AND completed_at >= CASE WHEN viewer = ? THEN ? ELSE ? END`,
      id,
      bringer,
      kept?.recorded_at ?? time,
      // Never shown: nothing compares as later than NULL.
      kept?.shown_at ?? null,
    );
    for (const { sequence, completion } of reported)
      db.query(
        "UPDATE game_calls SET completion = ? WHERE game_id = ? AND sequence = ?",
        withoutInputs(String(completion)),
        id,
        sequence!,
      );
  }
  return {
    /**
     * The text to keep of `viewer`'s report of a call: without its inputs when an item whose words
     * they may have had was erased since the call.
     */
    reported(id: string, viewer: string, sequence: number, completion: string) {
      const erased = first(
        `SELECT 1 AS hit FROM game_media WHERE game_id = ? AND erased_through >= ?
           AND (viewer = ? OR shown_at IS NOT NULL) LIMIT 1`,
        id,
        sequence,
        viewer,
      );
      return erased ? withoutInputs(completion) : completion;
    },
    /**
     * Dates `viewer`'s play and the first showing of each item the journal's new `entries`, theirs,
     * show; in their transaction.
     */
    shown(id: string, viewer: string, entries: readonly GameEvent[]) {
      for (const entry of entries) {
        if (entry.kind !== "action" || entry.event.kind !== "played") continue;
        if (!("objectId" in entry.event)) continue;
        db.query("INSERT OR REPLACE INTO game_media_plays VALUES (?, ?, ?)", id, viewer, now());
        if (entry.event.mediaId !== undefined)
          db.query(
            "UPDATE game_media SET shown_at = ? WHERE game_id = ? AND item = ? AND shown_at IS NULL",
            now(),
            id,
            entry.event.mediaId,
          );
      }
    },
    /** Whether `viewer` last showed or played something more than `withinS` seconds ago. */
    playedLate(id: string, viewer: string, withinS: number): boolean {
      const played = first(
        "SELECT played_at FROM game_media_plays WHERE game_id = ? AND viewer = ?",
        id,
        viewer,
      )?.played_at;
      return typeof played !== "number" || played + withinS * 1000 <= now();
    },
    /** Whether `viewer` may open an item's file: their own, or one its bringer lets finders open. */
    opens(id: string, viewer: string, item: string): boolean {
      const found = row(id, item);
      if (found?.state !== "kept") return false;
      return (
        found.viewer === viewer ||
        first(
          "SELECT 1 AS hit FROM game_media_findable WHERE game_id = ? AND viewer = ?",
          id,
          found.viewer!,
        ) !== undefined
      );
    },
    /** An item's words while they are kept, whoever brought it; read in the caller's transaction. */
    words(id: string, item: string): string | undefined {
      const words = row(id, item)?.words;
      return typeof words === "string" ? words : undefined;
    },
    /** `viewer`'s own item while the game has it; read in the caller's transaction. */
    own(id: string, viewer: string, item: string): MediaItem | undefined {
      const found = row(id, item);
      if (!found || found.viewer !== viewer) return undefined;
      return {
        item,
        kind: found.kind as MediaKind,
        state: found.state as MediaItemState,
        keep: found.state === "kept" ? "file" : "words",
        words: typeof found.words === "string" ? found.words : "",
      };
    },
    /** Whose item `key` names, by its desk id or by the thing it became, and whether it is kept. */
    holder(id: string, key: string) {
      return access(() => {
        for (const found of db.query("SELECT * FROM game_media WHERE game_id = ?", id)) {
          const item = String(found.item);
          const thing = broughtObjectId(item);
          if (item !== key && thing !== key) continue;
          return {
            item,
            thing,
            kind: found.kind as MediaKind,
            viewer: String(found.viewer),
            held: found.state !== "erased",
          };
        }
        return undefined;
      });
    },
    eraseWords,
    /** The items of one player of one game, as the media routes read and write them. */
    items(id: string, viewer: string, world: MediaWorld): MediaItems {
      const own = this.own;
      return {
        keep: async (_authorization, _scope, receipt, state, room) =>
          access((time) => {
            // The game ended while the desk checked the file: nothing of it is kept anywhere.
            if (!hasGame(id)) {
              if (state === "kept")
                queue("erase", receipt.item, { gameId: id, viewer, world }, time);
              return "erased";
            }
            const found = row(id, receipt.item);
            if (found) return found.state as MediaItemState;
            const full =
              room && noRoom(id, viewer, receipt.kind, room.limits, time, room.ticket ?? "");
            if (full) return full;
            db.query(
              "INSERT INTO game_media VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
              id,
              receipt.item,
              viewer,
              receipt.kind,
              state,
              receipt.words,
              time,
              world.tenantId,
              world.worldId,
            );
            return state;
          }),
        find: async (_authorization, _scope, item) => access(() => own(id, viewer, item)),
        settle: async (_authorization, _scope, receipt, state) =>
          access((time) => {
            if (state === "erased") return eraseWords(id, viewer, world, receipt, time);
            db.query(
              "UPDATE game_media SET state = 'words' WHERE game_id = ? AND item = ? AND state = 'kept'",
              id,
              receipt.item,
            );
          }),
      };
    },
    /** The yes and tickets of one player of one game. */
    tickets(id: string, viewer: string, world: MediaWorld): MediaTickets {
      const unfindable = () =>
        db.query("DELETE FROM game_media_findable WHERE game_id = ? AND viewer = ?", id, viewer);
      return {
        agreed: async () => {
          const notice = access(() =>
            first(
              "SELECT notice FROM game_media_consents WHERE game_id = ? AND viewer = ?",
              id,
              viewer,
            ),
          )?.notice;
          return typeof notice === "string" ? notice : undefined;
        },
        agree: async (_authorization, _scope, notice, findersOpen) =>
          access(() => {
            if (!hasGame(id)) return;
            db.query(
              "INSERT OR REPLACE INTO game_media_consents VALUES (?, ?, ?)",
              id,
              viewer,
              notice,
            );
            unfindable();
            if (findersOpen) db.query("INSERT INTO game_media_findable VALUES (?, ?)", id, viewer);
          }),
        withdraw: async () =>
          access(() => {
            unfindable();
            db.query(
              "DELETE FROM game_media_consents WHERE game_id = ? AND viewer = ?",
              id,
              viewer,
            );
          }),
        issue: async (_authorization, _scope, { id: ticketId, kind, lifetimeS }, limits) =>
          access((time) => {
            const refusal = noRoom(id, viewer, kind, limits, time);
            if (refusal) return refusal;
            db.query(
              `DELETE FROM game_media_tickets WHERE game_id = ? AND viewer = ? AND id IN (
                 SELECT id FROM game_media_tickets WHERE game_id = ? AND viewer = ?
                   AND (state <> 'checking' OR expires_at <= ?)
                 ORDER BY issued_at DESC, id LIMIT -1 OFFSET ?)`,
              id,
              viewer,
              id,
              viewer,
              time,
              FINISHED_TICKETS_KEPT,
            );
            db.query(
              "INSERT INTO game_media_tickets VALUES (?, ?, ?, ?, 'checking', NULL, NULL, ?, ?)",
              id,
              ticketId,
              viewer,
              kind,
              time,
              time + lifetimeS * 1000,
            );
            queue("collect", ticketId, { gameId: id, viewer, world }, time + UNCOLLECTED_MS, kind);
            return undefined;
          }),
        list: async () =>
          access(() =>
            db
              .query(
                `SELECT * FROM game_media_tickets WHERE game_id = ? AND viewer = ?
                 ORDER BY issued_at DESC, id LIMIT ?`,
                id,
                viewer,
                FINISHED_TICKETS_KEPT,
              )
              .map(ticketRow),
          ),
        find: async (_authorization, _scope, ticketId) =>
          access(() => {
            const found = ticket(id, viewer, ticketId);
            return found && ticketRow(found);
          }),
        answer: async (_authorization, _scope, ticketId, answer) =>
          access(() => {
            const found = ticket(id, viewer, ticketId);
            if (!found) return undefined;
            const next = answerTicket(ticketRow(found), answer);
            if (typeof next === "string") return next;
            db.query(
              "UPDATE game_media_tickets SET state = ?, outcome = ?, item = ? WHERE game_id = ? AND id = ?",
              next.state,
              next.outcome ?? null,
              next.item ?? null,
              id,
              ticketId,
            );
            return { ...next, expired: false };
          }),
      };
    },
    /** The desk work due now, the longest due first. */
    due(limit: number): MediaDeskJob[] {
      return access((time) =>
        db
          .query(
            "SELECT * FROM media_desk_jobs WHERE next_at <= ? ORDER BY next_at, id LIMIT ?",
            time,
            limit,
          )
          .map(jobOf),
      );
    },
    /** When the next desk work is due, a comparison included; undefined when none is left. */
    next(): number | undefined {
      const next = first(
        `SELECT min(at) AS next FROM (SELECT min(next_at) AS at FROM media_desk_jobs
           UNION ALL SELECT min(${COMPARE_AT}) FROM ${COMPARED} WHERE state = 'kept')`,
      )?.next;
      return next === null || next === undefined ? undefined : Number(next);
    },
    /**
     * Takes up to `limit` kept items due to be compared with the desk. Taking one counts as asking,
     * so an item whose desk didn't answer waits its turn again.
     */
    toCompare(limit: number) {
      return access((time) =>
        db
          .query(
            `SELECT game_id, item, viewer, tenant_id, world_id, coalesce(missing, 0) AS missing
               FROM ${COMPARED} WHERE state = 'kept' AND ${COMPARE_AT} <= ?
              ORDER BY ${COMPARE_AT} LIMIT ?`,
            time,
            limit,
          )
          .map((found) => {
            const kept = {
              gameId: String(found.game_id),
              viewer: String(found.viewer),
              item: String(found.item),
              world: { tenantId: String(found.tenant_id), worldId: String(found.world_id) },
              missing: found.missing === 1,
            };
            compared(kept, kept.missing, time);
            return kept;
          }),
      );
    },
    /** Records the desk's answer about an item taken: one missing for the second time is gone. */
    compared(
      kept: Pick<MediaDeskJob, "gameId" | "viewer" | "world"> & { item: string; missing: boolean },
      missing: boolean,
    ) {
      access((time) => {
        if (row(kept.gameId, kept.item)?.state !== "kept") return;
        compared(kept, missing, time);
        if (missing && kept.missing) queue("gone", kept.item, kept, time);
      });
    },
    /** Queues an item the desk says is gone, and answers with the work; undefined if it isn't kept. */
    gone(gameId: string, viewer: string, item: string): MediaDeskJob | undefined {
      return access((time) => {
        const found = row(gameId, item);
        if (found?.state !== "kept" || found.viewer !== viewer) return undefined;
        const world = { tenantId: String(found.tenant_id), worldId: String(found.world_id) };
        queue("gone", item, { gameId, viewer, world }, time);
        return jobOf(
          first("SELECT * FROM media_desk_jobs WHERE kind = 'gone' AND subject = ?", item)!,
        );
      });
    },
    /**
     * The item of a ticket its player never collected: refused from here on, in any game still
     * there, and queued to be erased at the desk. An item the game holds is left as it is.
     */
    abandon({ gameId, viewer, world, media }: MediaDeskJob, item: string) {
      access((time) => {
        if (row(gameId, item)) return;
        eraseWords(gameId, viewer, world, { item, kind: media! }, time);
        queue("erase", item, { gameId, viewer, world }, time);
      });
    },
    /** The digest of the definition a hosted store's games play, kept so its alarm can read it. */
    served(digest?: string): string | undefined {
      if (digest !== undefined)
        db.query("INSERT OR REPLACE INTO served_definition VALUES (1, ?)", digest);
      const kept = first("SELECT digest FROM served_definition")?.digest;
      return typeof kept === "string" ? kept : undefined;
    },
    done(job: MediaDeskJob) {
      db.query("DELETE FROM media_desk_jobs WHERE id = ?", job.id);
    },
    /** The desk did not confirm: ask again after a wait that doubles from a minute up to a day. */
    retry(job: MediaDeskJob) {
      const attempts = Number(
        first("SELECT attempts FROM media_desk_jobs WHERE id = ?", job.id)?.attempts ?? 0,
      );
      const wait = Math.min(FIRST_RETRY_MS * 2 ** Math.min(attempts, 20), LAST_RETRY_MS);
      db.query(
        "UPDATE media_desk_jobs SET attempts = attempts + 1, next_at = ? WHERE id = ?",
        now() + wait,
        job.id,
      );
    },
  };
}

/** A completion as stored, each model call's input text erased and its figures kept. */
function withoutInputs(completion: string) {
  const { modelCalls, ...rest } = JSON.parse(completion) as {
    modelCalls: { input: { text: string } }[];
  };
  return JSON.stringify({
    ...rest,
    modelCalls: modelCalls.map((call) => ({
      ...call,
      input: { ...call.input, text: ERASED_INPUT },
    })),
  });
}

/** Whether the saved journal ever had `item` brought into the game. */
export const everBrought = (journal: readonly GameEvent[], item: string) =>
  journal.some(
    (entry) =>
      entry.kind === "action" && entry.event.kind === "brought" && entry.event.mediaId === item,
  );
