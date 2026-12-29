import { broughtObjectId } from "@clockgrove/kernel";
import type { GameEvent } from "@clockgrove/simulator";
import {
  answerUpload,
  FINISHED_UPLOADS_KEPT,
  type MediaItem,
  type MediaItemState,
  type MediaItems,
  type MediaKind,
  type MediaReceipt,
  type MediaUploadRow,
  type MediaUploads,
  type MediaWorld,
} from "./player-media-intake.js";
import type { GameSql, SqlValue } from "./private-game-store.js";

type Row = Record<string, SqlValue>;

export const gameSender = (gameId: string, viewer: string) => `game:${gameId}:${viewer}`;
const COLLECTION_WINDOW_MS = 24 * 60 * 60 * 1000;
const FIRST_RETRY_MS = 60 * 1000;
const LAST_RETRY_MS = 24 * 60 * 60 * 1000;
/** What a deleted item's words leave behind in what a player's app reported of its model calls. */
const ERASED_INPUT = "erased";

export interface Removal {
  id: number;
  item: string;
  sender: string;
  world: MediaWorld;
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
    CREATE TABLE IF NOT EXISTS game_media_tickets (
      game_id TEXT NOT NULL,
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
    -- Status trims old tickets even when their items still await collection.
    CREATE TABLE IF NOT EXISTS game_media_pending (
      game_id TEXT NOT NULL, item TEXT NOT NULL, upload_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, item),
      FOREIGN KEY (game_id, item) REFERENCES game_media(game_id, item) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS game_media_pending_due ON game_media_pending(expires_at);
    -- Erase records outlive their game. Only these internal rows use the erase: prefix.
    -- For them outcome/item identify the tenant/world and issued_at/expires_at hold
    -- the attempt count and next due time. No player status query includes them.
    CREATE INDEX IF NOT EXISTS game_media_due ON game_media_tickets(expires_at) WHERE state='erase';
    CREATE TRIGGER IF NOT EXISTS games_leave_media BEFORE DELETE ON games BEGIN
      DELETE FROM game_media_tickets WHERE game_id=OLD.id AND state<>'erase';
      INSERT OR IGNORE INTO game_media_tickets
        SELECT game_id,'erase:'||item,viewer,kind,'erase',tenant_id,world_id,0,0 FROM game_media
        WHERE game_id = OLD.id AND state <> 'erased';
    END;
  `);
  const first = (sql: string, ...params: SqlValue[]): Row | undefined =>
    db.query(sql, ...params)[0];
  const hasGame = (id: string) =>
    first("SELECT 1 AS hit FROM games WHERE id = ?", id) !== undefined;
  const row = (id: string, item: string) =>
    first("SELECT * FROM game_media WHERE game_id = ? AND item = ?", id, item);
  function queue(item: string, gameId: string, viewer: string, world: MediaWorld, at: number) {
    db.query(
      `INSERT INTO game_media_tickets VALUES (?, 'erase:'||?, ?, 'erase', 'erase', ?, ?, 0, ?)
       ON CONFLICT(game_id,id) DO UPDATE SET expires_at=excluded.expires_at`,
      gameId,
      item,
      viewer,
      world.tenantId,
      world.worldId,
      at,
    );
  }
  const uploadRow = (found: Row): MediaUploadRow => ({
    uploadId: String(found.id),
    kind: found.kind as MediaKind,
    state: found.state as MediaUploadRow["state"],
    ...(found.outcome !== null && { outcome: String(found.outcome) }),
    ...(found.item !== null && { item: String(found.item) }),
    expired: found.state === "checking" && Number(found.expires_at) <= now(),
  });
  const upload = (id: string, viewer: string, uploadId: string) =>
    first(
      "SELECT * FROM game_media_tickets WHERE state <> 'erase' AND game_id = ? AND viewer = ? AND id = ?",
      id,
      viewer,
      uploadId,
    );
  function acknowledge(id: string, item: string) {
    db.query("DELETE FROM game_media_pending WHERE game_id = ? AND item = ?", id, item);
  }
  function expire(pending: Row, time: number) {
    const id = String(pending.game_id);
    const item = String(pending.item);
    db.query(
      "DELETE FROM game_media_tickets WHERE game_id = ? AND id = ? AND item = ?",
      id,
      pending.upload_id!,
      item,
    );
    eraseWords(
      id,
      String(pending.viewer),
      { tenantId: String(pending.tenant_id), worldId: String(pending.world_id) },
      { item, kind: pending.kind as MediaKind },
      time,
    );
  }
  const pendingItems = "SELECT * FROM game_media_pending JOIN game_media USING (game_id, item)";
  /** A late request cannot win a race with a delayed alarm. */
  function expired(id: string, item: string, time: number) {
    const pending = first(
      `${pendingItems} WHERE game_id = ? AND item = ? AND expires_at <= ?`,
      id,
      item,
      time,
    );
    if (!pending) return false;
    expire(pending, time);
    return true;
  }
  /**
   * Why a kind has no room, counted as the shared world counts: items still kept and uploads still
   * being checked, `own` upload's place being the one a new item takes.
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
    if (kept) {
      acknowledge(id, item);
      queue(item, id, bringer, world, time);
    }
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
    /** A successful bring claims the item in the same transaction as its journal entry. */
    recordActions(id: string, entries: readonly GameEvent[]) {
      for (const entry of entries) {
        if (entry.kind !== "action") continue;
        if (entry.event.kind === "brought") acknowledge(id, entry.event.mediaId);
        if (entry.event.kind === "played" && "mediaId" in entry.event)
          db.query(
            "UPDATE game_media SET shown_at = ? WHERE game_id = ? AND item = ? AND shown_at IS NULL",
            now(),
            id,
            entry.event.mediaId,
          );
      }
    },
    /**
     * Whether `viewer` may open an item's file: their own, or one whose bringer's yes is to `notice`,
     * the one that says finders can open it.
     */
    opens(id: string, viewer: string, item: string, notice: string | undefined): boolean {
      const found = row(id, item);
      if (found?.state !== "kept") return false;
      if (found.viewer === viewer) return true;
      const yes = first(
        "SELECT notice FROM game_media_consents WHERE game_id = ? AND viewer = ?",
        id,
        found.viewer!,
      );
      return notice !== undefined && yes?.notice === notice;
    },
    /** An item's words while they are kept, whoever brought it; read in the caller's transaction. */
    words(id: string, item: string): string | undefined {
      const words = row(id, item)?.words;
      return typeof words === "string" ? words : undefined;
    },
    /** `viewer`'s own item while the game has it; read in the caller's transaction. */
    own(id: string, viewer: string, item: string): MediaItem | undefined {
      const found = row(id, item);
      if (!found || found.viewer !== viewer || expired(id, item, now())) return undefined;
      return {
        item,
        kind: found.kind as MediaKind,
        state: found.state as MediaItemState,
        keep: found.state === "kept" ? "file" : "words",
        words: typeof found.words === "string" ? found.words : "",
      };
    },
    /** Whose item `key` names, by its id or by the thing it became, and whether it is kept. */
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
            if (!hasGame(id)) return "erased";
            const found = row(id, receipt.item);
            if (found) return found.state as MediaItemState;
            const full =
              room && noRoom(id, viewer, receipt.kind, room.limits, time, room.upload ?? "");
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
    /** The yes and uploads of one player of one game. */
    uploads(id: string, viewer: string): MediaUploads {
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
        agree: async (_authorization, _scope, notice) =>
          access(() => {
            if (hasGame(id))
              db.query(
                "INSERT OR REPLACE INTO game_media_consents VALUES (?, ?, ?)",
                id,
                viewer,
                notice,
              );
          }),
        withdraw: async () =>
          access(() => {
            db.query(
              "DELETE FROM game_media_consents WHERE game_id = ? AND viewer = ?",
              id,
              viewer,
            );
          }),
        issue: async (_authorization, _scope, { id: uploadId, kind, lifetimeS }, limits) =>
          access((time) => {
            const refusal = noRoom(id, viewer, kind, limits, time);
            if (refusal) return refusal;
            db.query(
              `DELETE FROM game_media_tickets WHERE state <> 'erase' AND game_id = ? AND viewer = ? AND id IN (
                 SELECT id FROM game_media_tickets WHERE state <> 'erase' AND game_id = ? AND viewer = ?
                   AND (state <> 'checking' OR expires_at <= ?)
                 ORDER BY issued_at DESC, id LIMIT -1 OFFSET ?)`,
              id,
              viewer,
              id,
              viewer,
              time,
              FINISHED_UPLOADS_KEPT,
            );
            db.query(
              "INSERT INTO game_media_tickets VALUES (?, ?, ?, ?, 'checking', NULL, NULL, ?, ?)",
              id,
              uploadId,
              viewer,
              kind,
              time,
              time + lifetimeS * 1000,
            );
            return undefined;
          }),
        list: async () =>
          access(() =>
            db
              .query(
                `SELECT * FROM game_media_tickets WHERE state <> 'erase' AND game_id = ? AND viewer = ?
                 ORDER BY issued_at DESC, id LIMIT ?`,
                id,
                viewer,
                FINISHED_UPLOADS_KEPT,
              )
              .map(uploadRow),
          ),
        find: async (_authorization, _scope, uploadId) =>
          access(() => {
            const found = upload(id, viewer, uploadId);
            return found && uploadRow(found);
          }),
        collect: async (_authorization, _scope, uploadId) =>
          access((time) => {
            const found = upload(id, viewer, uploadId);
            if (!found) return undefined;
            if (typeof found.item === "string") {
              if (expired(id, found.item, time)) return undefined;
              acknowledge(id, found.item);
            }
            return uploadRow(found);
          }),
        answer: async (_authorization, _scope, uploadId, answer) =>
          access(() => {
            const found = upload(id, viewer, uploadId);
            if (!found) return undefined;
            const next = answerUpload(uploadRow(found), answer);
            if (typeof next === "string") return next;
            db.query(
              "UPDATE game_media_tickets SET state = ?, outcome = ?, item = ? WHERE game_id = ? AND id = ?",
              next.state,
              next.outcome ?? null,
              next.item ?? null,
              id,
              uploadId,
            );
            return { ...next, expired: false };
          }),
      };
    },
    reserve(item: string, gameId: string, viewer: string, world: MediaWorld) {
      access((time) => queue(item, gameId, viewer, world, time + LAST_RETRY_MS));
    },
    finish(
      id: string,
      viewer: string,
      uploadId: string,
      world: MediaWorld,
      receipt: MediaReceipt,
      limits: { perVisitor: number; worldTotal: number },
    ) {
      access((time) => {
        const { item, kind, words, keep } = receipt;
        const ticket = upload(id, viewer, uploadId);
        const refusal = noRoom(id, viewer, kind, limits, time, uploadId);
        if (
          !ticket ||
          ticket.state !== "checking" ||
          Number(ticket.expires_at) <= time ||
          refusal
        ) {
          if (refusal)
            db.query(
              "UPDATE game_media_tickets SET state='refused', outcome=? WHERE game_id=? AND id=? AND state='checking'",
              refusal.replace("_", "-"),
              id,
              uploadId,
            );
          queue(item, id, viewer, world, time);
          return;
        }
        db.query(
          "INSERT INTO game_media VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
          id,
          item,
          viewer,
          kind,
          keep === "file" ? "kept" : "words",
          words,
          time,
          world.tenantId,
          world.worldId,
        );
        db.query(
          "UPDATE game_media_tickets SET state='passed', item=? WHERE game_id=? AND id=?",
          item,
          id,
          uploadId,
        );
        db.query(
          "INSERT INTO game_media_pending VALUES (?, ?, ?, ?)",
          id,
          item,
          uploadId,
          time + COLLECTION_WINDOW_MS,
        );
        db.query("DELETE FROM game_media_tickets WHERE game_id=? AND id='erase:'||?", id, item);
      });
    },
    due(limit: number): Removal[] {
      return access((time) => {
        for (const pending of db.query(
          `${pendingItems} WHERE expires_at <= ? ORDER BY expires_at, item LIMIT ?`,
          time,
          limit,
        ))
          expire(pending, time);
        return db
          .query(
            "SELECT rowid AS job_id, substr(id,7) AS subject, game_id, viewer, outcome AS tenant_id, item AS world_id FROM game_media_tickets WHERE state='erase' AND expires_at <= ? ORDER BY expires_at, id LIMIT ?",
            time,
            limit,
          )
          .map((job) => ({
            id: Number(job.job_id),
            item: String(job.subject),
            sender: gameSender(String(job.game_id), String(job.viewer)),
            world: { tenantId: String(job.tenant_id), worldId: String(job.world_id) },
          }));
      });
    },
    next(): number | undefined {
      const next = first(
        `SELECT min(deadline) AS next FROM (
           SELECT min(expires_at) AS deadline FROM game_media_tickets WHERE state='erase'
           UNION ALL SELECT min(expires_at) FROM game_media_pending)`,
      )?.next;
      return next == null ? undefined : Number(next);
    },
    done(job: Removal) {
      db.query(
        "DELETE FROM game_media_tickets WHERE rowid = ? AND id='erase:'||?",
        job.id,
        job.item,
      );
    },
    retry(job: Removal) {
      const attempts = Number(
        first(
          "SELECT issued_at AS attempts FROM game_media_tickets WHERE rowid = ? AND id='erase:'||?",
          job.id,
          job.item,
        )?.attempts ?? 0,
      );
      const wait = Math.min(FIRST_RETRY_MS * 2 ** Math.min(attempts, 20), LAST_RETRY_MS);
      db.query(
        "UPDATE game_media_tickets SET issued_at = issued_at + 1, expires_at = ? WHERE rowid = ? AND id='erase:'||?",
        now() + wait,
        job.id,
        job.item,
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
