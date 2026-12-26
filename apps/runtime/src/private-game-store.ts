import { encodeCanonicalNode, evaluateDeliveryPolicy } from "@clockgrove/application";
import type { DeliveryDecision, RunView } from "@clockgrove/contracts";
import type { GameAnswer, GameEvent, GameRows, GameStanding } from "@clockgrove/simulator";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { base64url } from "jose";

import { type CostRow, costTotals } from "./cost-totals.js";
import { type callRecord, completion } from "./private-game-calls.js";

import { GAME_EVENT_PAGE, type GameEventQuery } from "./private-game-events.js";
import { openGameMediaStore } from "./private-game-media-store.js";
import {
  changedNews,
  type NewsAgreement,
  type NewsChange,
  type NewsKind,
  NO_NEWS,
  newsConsent,
} from "./private-game-news.js";

type Call = ReturnType<typeof callRecord>;

// Client USD can exceed the safe integer range after scaling. Round the submitted
// decimal once per call, even when its JSON representation uses an exponent.
export function microdollars(usd: number) {
  const [amount, exponent] = String(usd).split("e");
  const [whole, fraction = ""] = amount!.split(".");
  const places = Number(exponent ?? 0) + 6 - fraction.length;
  const digits = BigInt(whole + fraction);
  const unit = 10n ** BigInt(Math.abs(places));
  const rounded = places >= 0 ? digits * unit : (digits + unit / 2n) / unit;
  return rounded <= Number.MAX_SAFE_INTEGER ? Number(rounded) : rounded.toString();
}

// Local policy limits abandoned games because guests can start them without an account.
const MAX_GAMES = 1024;
// Issue 1537 measures inactivity in elapsed days from the player's latest request.
const DAY_MS = 24 * 60 * 60 * 1000;

/** A game's stored status from the simulator's own standing: only it counts the game's turns. */
function status({ outcome }: GameAnswer, { finished }: GameStanding) {
  if (outcome === "won") return "won";
  return finished ? "ended" : "playing";
}

/** The key an action ID is kept under: each visitor's action IDs are their own. */
const actionKey = (viewer: string, actionId: string) => JSON.stringify([viewer, actionId]);

/** What one visitor of a game keeps for themselves: their refusals and assists switch. */
interface VisitorState {
  assists: boolean;
  refusal: NonNullable<GameAnswer["refusal"]> | null;
  refusals: NonNullable<GameAnswer["refusal"]>[];
}

/** A game's stored state: the shared journal and each visitor's own state by guest id. */
interface StoredState {
  journal: GameEvent[];
  /** Absent until a subscription can cross a terminal journal position. */
  endings?: { position: number; status: "won" | "ended" }[];
  visitors: Record<string, VisitorState>;
}

/** One visitor's view of a game: the shared journal and endings with that visitor's own state. */
export type RecordState = Omit<StoredState, "visitors"> & VisitorState;

const freshVisitor = (): VisitorState => ({ assists: false, refusal: null, refusals: [] });

/**
 * The words `speaker` spoke in the action at journal position `cause`, if it is a say, a whisper
 * or a talk: a talk's visitor asked its topic, and its character answered its reply.
 */
function spoken(
  journal: readonly GameEvent[],
  cause: number,
  speaker: { readonly kind: "visitor" | "inhabitant" },
) {
  const entry = journal[cause - 1];
  if (entry?.kind !== "action") return undefined;
  const { action } = entry;
  if (action.kind === "say" || action.kind === "whisper") return action.text;
  if (action.kind === "talk")
    return speaker.kind === "inhabitant" ? action.reply?.text : action.topic;
  return undefined;
}

/**
 * A game's state as its row holds it. A visitor's words are kept once, in their action: each
 * listener's speech entry leaves them out, so many listeners cannot outgrow the row (issue 1883).
 */
function stored(state: StoredState) {
  const journal = state.journal.map((entry) => {
    if (entry.kind !== "perception" || entry.perception.kind !== "speech") return entry;
    const { text, ...perception } = entry.perception;
    return spoken(state.journal, entry.cause, perception.speaker) === text
      ? { ...entry, perception }
      : entry;
  });
  return JSON.stringify({ ...state, journal });
}

/** A row's state, each listener's speech entry given its words back from its action. */
function parsed(row: string): StoredState {
  const state: StoredState = JSON.parse(row);
  const journal = state.journal.map((entry) => {
    if (entry.kind !== "perception" || entry.perception.kind !== "speech") return entry;
    if (entry.perception.text !== undefined) return entry;
    const text = spoken(state.journal, entry.cause, entry.perception.speaker) ?? "";
    return { ...entry, perception: { ...entry.perception, text } };
  });
  return { ...state, journal };
}

function visitorView({ visitors, ...shared }: StoredState, guestId: string): RecordState {
  return { ...shared, ...(visitors[guestId] ?? freshVisitor()) };
}

/** How long an invitation to join a game stays usable. */
export const INVITATION_MS = 24 * 60 * 60 * 1000;

/** What the store keeps of an invitation, a pass or an ended token: its SHA-256 digest. */
async function secretDigest(secret: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return base64url.encode(new Uint8Array(digest));
}

/**
 * How long a pass stays usable (issue 2087): time to open another app and type a few words, and no
 * more, since the words alone carry the visitor.
 */
export const PASS_MS = 10 * 60 * 1000;
/** Five words of the 2,048 are 55 bits: past guessing in `PASS_MS` at any rate a world serves. */
const PASS_WORDS = 5;

const passWords = () =>
  Array.from(
    crypto.getRandomValues(new Uint16Array(PASS_WORDS)),
    // The list's length divides 2^16, so every word is as likely.
    (value) => wordlist[value % wordlist.length],
  ).join(" ");

/** A pass's words as issued, however a person typed them: any case, spacing or punctuation. */
const spokenWords = (pass: string) =>
  pass
    .toLowerCase()
    .match(/[a-z]+/gu)
    ?.join(" ") ?? "";

/**
 * A token's digest without its signature: the signature covers these exact bytes, so no other
 * spelling of the same token passes for another one.
 */
const tokenDigest = (token: string) => secretDigest(token.slice(0, token.lastIndexOf(".")));

export type SqlValue = string | number | null;

/**
 * How long a pending shared command's `retry` stays valid: five minutes for a client to recover a
 * timed-out answer.
 */
export const GUEST_RETRY_MS = 5 * 60 * 1000;

/**
 * The longest a guest request may work under a keyed shared action's claim: the `shared_retry`
 * window. The store enforces it: past it, the holder's bytes step and its check before observing
 * are refused, so the holder neither submits nor reads perceptions again.
 */
export const GUEST_ACTION_REQUEST_MS = GUEST_RETRY_MS;
/**
 * A claim outlasts its holder's request by this margin, so a holder whose last check passed has
 * finished that step before another call can take the key over.
 */
export const GUEST_ACTION_MARGIN_MS = 60 * 1000;
/** How long a keyed shared action's claim lasts: its request lifetime and the margin. */
export const GUEST_ACTION_CLAIM_MS = GUEST_ACTION_REQUEST_MS + GUEST_ACTION_MARGIN_MS;

/** One step of a keyed shared-play action; see `guestAction`. */
export type GuestActionStep =
  | Record<string, never>
  | { claim: string }
  | { holder: string; bytes: string; listener?: string; replaces?: string }
  | { check: string }
  | { answer: string }
  | { release: string };
export type GuestActionState =
  | { state: "reused" | "running" | "free" }
  | { state: "answer"; answer: string }
  | { state: "run"; bytes?: string; listener?: string };

const bodies = new WeakMap<Response, string>();

/** `response` with its body as `change` leaves it; what a keyed act keeps stays as it was. */
export function changedAnswer(response: Response, change: (body: string) => string): Response {
  const text = bodies.get(response);
  const changed = text === undefined ? undefined : change(text);
  return changed === undefined || changed === text ? response : new Response(changed, response);
}

/** A no-store JSON response whose body text a keyed act can keep as its answer. */
export function jsonAnswer(value: unknown, status = 200): Response {
  const text = JSON.stringify(value);
  const response = new Response(text, {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
  bodies.set(response, text);
  return response;
}

/**
 * The synchronous SQL the store needs: Node's `node:sqlite` and a Durable Object's storage both
 * provide it. `exec` runs unparameterized statements; `transaction` runs `run` atomically.
 */
export interface GameSql {
  exec(sql: string): void;
  query(sql: string, ...params: SqlValue[]): Record<string, SqlValue>[];
  transaction<T>(run: () => T): T;
}

/** A Durable Object's SQL storage as the store's port. */
export function durableObjectGameSql(storage: {
  sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(fn: () => T): T;
}): GameSql {
  return {
    exec: (sql) => void storage.sql.exec(sql).toArray(),
    query: (sql, ...params) =>
      storage.sql.exec(sql, ...params).toArray() as Record<string, SqlValue>[],
    transaction: (run) => storage.transactionSync(run),
  };
}

export type GameStore = ReturnType<typeof openGameStore>;

export function openGameStore(db: GameSql, now: () => number) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS issuer (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dealer (
      id INTEGER PRIMARY KEY CHECK (id = 1), position TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS read_audit (
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      viewer TEXT NOT NULL, game_id TEXT, operation TEXT NOT NULL, decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL,
      lifetime_ms INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL, turn INTEGER NOT NULL, status TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_activity (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      active_at INTEGER NOT NULL, closed_at INTEGER,
      started INTEGER NOT NULL, won INTEGER NOT NULL, playing INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS activity_game ON game_activity(game_id, closed_at);
    CREATE INDEX IF NOT EXISTS activity_idle ON game_activity(active_at, sequence) WHERE playing = 1;
    CREATE INDEX IF NOT EXISTS activity_start ON game_activity(sequence) WHERE started = 1;
    CREATE INDEX IF NOT EXISTS activity_win ON game_activity(sequence) WHERE won = 1;
    INSERT INTO game_activity(game_id, active_at, started, won, playing)
      SELECT id, expires_at - lifetime_ms, 0, 0, status = 'playing' FROM games
      WHERE NOT EXISTS (SELECT 1 FROM game_activity WHERE game_id = games.id);
    CREATE TABLE IF NOT EXISTS game_calls (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL, record TEXT NOT NULL, completion TEXT, completed_at INTEGER,
      action_id TEXT, UNIQUE (game_id, action_id), PRIMARY KEY (game_id, sequence)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_call_audit (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL, read_at INTEGER NOT NULL, after_sequence INTEGER NOT NULL,
      page_size INTEGER NOT NULL, conversation INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS game_call_audit_game ON game_call_audit(game_id);
    CREATE TABLE IF NOT EXISTS game_action_answers (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      action_id TEXT NOT NULL, request TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (game_id, action_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_rows (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      collection TEXT NOT NULL, row_key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (game_id, collection, row_key)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS guest_actions (
      owner TEXT NOT NULL, key TEXT NOT NULL, request TEXT NOT NULL, bytes TEXT,
      listener TEXT, answer TEXT, holder TEXT, claimed_until INTEGER, created_at INTEGER NOT NULL,
      PRIMARY KEY (owner, key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_actions_created ON guest_actions(created_at);
    CREATE INDEX IF NOT EXISTS games_owner ON games(owner);
    CREATE TABLE IF NOT EXISTS game_members (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      viewer TEXT NOT NULL, name TEXT, joined_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, viewer)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS game_members_viewer ON game_members(viewer);
    CREATE TABLE IF NOT EXISTS game_invitations (
      digest TEXT PRIMARY KEY,
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS game_invitations_game ON game_invitations(game_id, created_at);
    CREATE INDEX IF NOT EXISTS game_invitations_expiry ON game_invitations(expires_at);
    CREATE TABLE IF NOT EXISTS guest_passes (
      viewer TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, subject TEXT NOT NULL,
      game_id TEXT REFERENCES games(id) ON DELETE CASCADE,
      token TEXT NOT NULL, token_expires_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_passes_game ON guest_passes(game_id);
    CREATE INDEX IF NOT EXISTS guest_passes_expiry ON guest_passes(expires_at);
    CREATE TABLE IF NOT EXISTS ended_tokens (
      digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ended_tokens_expiry ON ended_tokens(expires_at);
    CREATE TABLE IF NOT EXISTS game_call_viewers (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY (game_id, sequence)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_hosts (
      game_id TEXT PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
      host TEXT NOT NULL, subject TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_news (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      viewer TEXT NOT NULL, version INTEGER NOT NULL, agreement TEXT NOT NULL,
      PRIMARY KEY (game_id, viewer)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS game_news_signals (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      viewer TEXT NOT NULL, event_id TEXT NOT NULL, version INTEGER NOT NULL, decision TEXT NOT NULL,
      PRIMARY KEY (game_id, viewer, event_id)
    ) STRICT;
  `);
  db.query(
    "INSERT OR IGNORE INTO issuer VALUES (1, ?)",
    base64url.encode(crypto.getRandomValues(new Uint8Array(32))),
  );
  const key = db.query("SELECT key FROM issuer WHERE id = 1")[0]?.key;
  if (typeof key !== "string") throw new Error("Missing guest issuer key");
  let pseudonymKey: ReturnType<typeof crypto.subtle.importKey> | undefined;
  async function pseudonym(owner: string) {
    pseudonymKey ??= crypto.subtle.importKey(
      "raw",
      new Uint8Array(base64url.decode(key as string)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const digest = await crypto.subtle.sign(
      "HMAC",
      await pseudonymKey,
      new TextEncoder().encode(`private-game-player:${owner}`),
    );
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  }
  const statement =
    (sql: string) =>
    (...params: SqlValue[]) =>
      db.query(sql, ...params);
  const first =
    (sql: string) =>
    (...params: SqlValue[]): Record<string, SqlValue> | undefined =>
      db.query(sql, ...params)[0];
  // Every lookup that authorizes a player on a game admits any of its members.
  const member = "EXISTS (SELECT 1 FROM game_members WHERE game_id = games.id AND viewer = ?)";
  const inspectGame = first("SELECT state, status, owner FROM games WHERE id = ?");
  const peekGame = first(
    `SELECT state, status FROM games WHERE id = ? AND ${member} AND expires_at > ?`,
  );
  /** The member's view of their game, read without extending, recording or auditing anything. */
  function peekRecord(id: string, viewer: string): RecordState | undefined {
    const prior = peekGame(id, viewer, now())?.state;
    if (typeof prior !== "string") return undefined;
    return visitorView(parsed(prior), viewer);
  }
  const plays = first("SELECT 1 FROM game_members WHERE viewer = ? LIMIT 1");
  const audit = statement(
    "INSERT INTO read_audit(viewer,game_id,operation,decision) VALUES(?,?,?,?)",
  );
  const retire = statement("DELETE FROM games WHERE expires_at <= ?");
  const lapse = statement("DELETE FROM game_invitations WHERE expires_at <= ?");
  // Serialize retirement with both refresh and the capacity check across server processes.
  function access<T>(run: (time: number) => T): T {
    return db.transaction(() => {
      const time = now();
      retire(time);
      lapse(time);
      return run(time);
    });
  }
  const media = openGameMediaStore(db, now, access);
  const load = first(`
    UPDATE games SET expires_at = max(expires_at, ? + lifetime_ms)
    WHERE id = ? AND ${member} RETURNING state, status
  `);
  const addMember = statement("INSERT INTO game_members VALUES (?, ?, ?, ?)");
  const addHost = statement("INSERT INTO game_hosts VALUES (?, ?, ?)");
  const programGame = first(`
    SELECT game_hosts.subject, games.status FROM game_hosts JOIN games ON games.id = game_hosts.game_id
    WHERE game_id = ? AND host = ?
  `);
  const isMember = first("SELECT 1 FROM game_members WHERE game_id = ? AND viewer = ?");
  // Insertion order is the journal's join order: joins commit one at a time, and a wall clock
  // that steps back must not reorder who leads.
  const memberRows = statement(
    "SELECT viewer, name FROM game_members WHERE game_id = ? ORDER BY rowid",
  );
  const starter = first("SELECT owner, status FROM games WHERE id = ?");
  // The visitor who leads a game: its earliest present member, the starter until they leave.
  const leader = (id: string) => memberRows(id)[0]?.viewer;
  const forgetMember = statement("DELETE FROM game_members WHERE game_id = ? AND viewer = ?");
  const invitationGame = first("SELECT game_id FROM game_invitations WHERE digest = ?");
  const outstanding = statement(
    "SELECT digest FROM game_invitations WHERE game_id = ? ORDER BY created_at, rowid",
  );
  const forgetInvitation = statement("DELETE FROM game_invitations WHERE digest = ?");
  const keepInvitation = statement("INSERT INTO game_invitations VALUES (?, ?, ?, ?)");
  const withdrawInvitation = statement(
    "DELETE FROM game_invitations WHERE digest = ? AND game_id = ? RETURNING digest",
  );
  const lapsePasses = statement("DELETE FROM guest_passes WHERE expires_at <= ?");
  const forgetEnded = statement("DELETE FROM ended_tokens WHERE expires_at <= ?");
  const keepPass = statement("INSERT OR REPLACE INTO guest_passes VALUES (?, ?, ?, ?, ?, ?, ?)");
  const passOf = first("SELECT * FROM guest_passes WHERE digest = ?");
  const forgetPass = statement("DELETE FROM guest_passes WHERE digest = ?");
  const endToken = statement("INSERT OR IGNORE INTO ended_tokens VALUES (?, ?)");
  const ended = first("SELECT 1 FROM ended_tokens WHERE digest = ?");
  /** `access`, with every pass and ended token past its time forgotten first. */
  const passAccess = <T>(run: (time: number) => T): T =>
    access((time) => {
      lapsePasses(time);
      forgetEnded(time);
      return run(time);
    });
  const insert = statement(`
    INSERT INTO games (id, owner, state, lifetime_ms, expires_at, started_at, turn, status)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM games) < ? RETURNING id
  `);
  // Each player request closes the preceding interval. A later undo or read never
  // overwrites a transition, even when several requests share one clock tick.
  function recordActivity(id: string, previous: SqlValue = null) {
    if (previous !== null)
      db.query(
        `UPDATE game_activity SET closed_at = (SELECT expires_at - lifetime_ms FROM games WHERE id = ?)
        WHERE game_id = ? AND closed_at IS NULL`,
        id,
        id,
      );
    db.query(
      `INSERT INTO game_activity(game_id, active_at, started, won, playing)
      SELECT id, expires_at - lifetime_ms, ? IS NULL, status = 'won' AND ? IS NOT 'won', status = 'playing'
      FROM games WHERE id = ?`,
      previous,
      previous,
      id,
    );
  }
  const summaries = statement(`
    SELECT id, owner, started_at, expires_at - lifetime_ms AS active_at, turn, status
    FROM games WHERE (? IS NULL OR (expires_at - lifetime_ms, id) < (?, ?))
    ORDER BY active_at DESC, id DESC LIMIT ?
  `);
  const append = first(`
    INSERT INTO game_calls (game_id, sequence, record, action_id)
    SELECT ?, coalesce(max(sequence), 0) + 1, ?, ? FROM game_calls WHERE game_id = ?
    RETURNING sequence
  `);
  const keyedSequence = first(
    "SELECT sequence FROM game_calls WHERE game_id = ? AND action_id = ?",
  );
  const actionSequence = (id: string, viewer: string, actionId: string) =>
    keyedSequence(id, actionKey(viewer, actionId));
  const keepCallViewer = statement("INSERT INTO game_call_viewers VALUES (?, ?, ?)");
  const callOf = first(
    "SELECT 1 AS hit FROM game_call_viewers WHERE game_id = ? AND sequence = ? AND viewer = ?",
  );
  const keepAnswer = statement("INSERT INTO game_action_answers VALUES (?, ?, ?, ?, ?)");
  // Status 0 marks an answer the MCP gave before the game acted: a read or a refused id.
  const keepToolAnswer = statement(`
    INSERT OR IGNORE INTO game_action_answers
    SELECT id, ?, ?, 0, ? FROM games WHERE id = ? AND ${member}
  `);
  const answered = first(
    "SELECT 1 AS hit FROM game_action_answers WHERE game_id = ? AND action_id = ?",
  );
  const taken = (id: string, viewer: string, actionId: string) =>
    !!actionSequence(id, viewer, actionId) || !!answered(id, actionKey(viewer, actionId));
  const storedAnswer = first(`
    SELECT request, game_action_answers.status, body FROM game_action_answers
    JOIN games ON games.id = game_id WHERE game_id = ? AND action_id = ? AND ${member}
  `);
  // Logs `viewer`'s call; only they may complete it, by its sequence or their action ID.
  function log(
    id: string,
    viewer: string,
    call: Call,
    response?: Response,
    actionId: string | null = null,
    request: string | null = null,
  ) {
    const key = actionId === null ? null : actionKey(viewer, actionId);
    const sequence = append(id, JSON.stringify(call), key, id)?.sequence;
    if (typeof sequence !== "number") throw new Error("Missing call sequence");
    keepCallViewer(id, sequence, viewer);
    response ??= jsonAnswer({ sequence });
    response.headers.set("Clockgrove-Call-Sequence", String(sequence));
    if (actionId) {
      const body = bodies.get(response);
      if (body === undefined) throw new Error("Unrecorded act answer");
      // An act with no readable body keeps an empty request, which no repeat matches.
      keepAnswer(id, key, request ?? "", response.status, body);
    }
    return response;
  }
  const forgetGuestActions = statement("DELETE FROM guest_actions WHERE created_at < ?");
  const claimGuestAction = statement(`
    INSERT INTO guest_actions VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    ON CONFLICT (owner, key) DO UPDATE SET holder = excluded.holder,
      claimed_until = excluded.claimed_until
  `);
  const keepGuestBytes = statement(
    // Bytes are kept once; a withheld marker ('') gives way to the bytes once their text is cleared, and
    // bytes the world refused for its state having moved give way to those sent anew.
    "UPDATE guest_actions SET bytes = ?, listener = ? WHERE owner = ? AND key = ? AND (bytes IS NULL OR bytes = '' OR bytes = ?)",
  );
  const answerGuestAction = statement(`
    INSERT INTO guest_actions VALUES (?, ?, ?, NULL, NULL, ?, NULL, NULL, ?)
    ON CONFLICT (owner, key) DO UPDATE SET answer = excluded.answer, holder = NULL,
      claimed_until = NULL
  `);
  const releaseGuestAction = statement(
    "UPDATE guest_actions SET holder = NULL, claimed_until = NULL WHERE owner = ? AND key = ? AND holder = ?",
  );
  const guestAction = first(
    "SELECT request, bytes, listener, answer, holder, claimed_until FROM guest_actions WHERE owner = ? AND key = ?",
  );
  const putRow = statement(`
    INSERT INTO game_rows VALUES (?, ?, ?, ?)
    ON CONFLICT (game_id, collection, row_key) DO UPDATE SET value = excluded.value
  `);
  const dropRow = statement(
    "DELETE FROM game_rows WHERE game_id = ? AND collection = ? AND row_key = ?",
  );
  // A world's values hold bigints, which only the canonical node's JSON keeps.
  const rowText = (value: unknown) => JSON.stringify(encodeCanonicalNode(value));
  // MCP presentation belongs to a membership. Keep it separate from the
  // simulator's rows so a preference never rewrites or replays the journal.
  const turnMedia = "mcp.turn-media";
  const preference = first(`
    SELECT r.value FROM games g
    JOIN game_members m ON m.game_id = g.id AND m.viewer = ?
    LEFT JOIN game_rows r ON r.game_id = g.id AND r.collection = ? AND r.row_key = m.viewer
    WHERE g.id = ? AND g.expires_at > ?
  `);
  function putRows(id: string, rows: GameRows) {
    for (const [table, key, value] of rows.all()) putRow(id, table, key, rowText(value));
  }
  /** Writes only the rows an act changed; the journal saved with them is what a game resumes from. */
  function keepRows(id: string, rows: GameRows) {
    for (const { table, key, after } of rows.changes())
      if (after === undefined) dropRow(id, table, key);
      else putRow(id, table, key, rowText(after));
  }
  const change = statement(
    "UPDATE games SET state = ?, turn = ?, status = ? WHERE id = ? AND state = ? RETURNING id",
  );
  // Saves one visitor's move: the shared journal, the world's changed rows and only that visitor's
  // own state, forgetting the state of a visitor who `departed`.
  function save(
    id: string,
    prior: string,
    previous: SqlValue | undefined,
    guestId: string,
    answer: GameAnswer,
    standing: GameStanding,
    journal: GameEvent[],
    rows: GameRows,
    visitor: VisitorState,
    departed?: string,
  ) {
    const kept: StoredState = JSON.parse(prior);
    const turn = standing.turns;
    const outcome = status(answer, standing);
    let { endings } = kept;
    if (previous === "playing" && outcome !== "playing")
      (endings ??= []).push({ position: journal.length, status: outcome });
    const visitors = { ...kept.visitors, [guestId]: visitor };
    if (departed !== undefined) delete visitors[departed];
    const updated = stored({ journal, ...(endings && { endings }), visitors });
    if (change(updated, turn, outcome, id, prior).length !== 1) return false;
    media.shown(id, journal.slice(kept.journal.length));
    keepRows(id, rows);
    return true;
  }
  const owns = first(`SELECT 1 FROM games WHERE id = ? AND ${member}`);
  const finish = statement(
    "UPDATE game_calls SET completion = ?, completed_at = ? WHERE game_id = ? AND sequence = ? AND completion IS NULL RETURNING sequence",
  );
  const exists = first("SELECT 1 FROM game_calls WHERE game_id = ? AND sequence = ?");
  const prompt = first(
    "SELECT record, completion, completed_at, owner FROM game_calls JOIN games ON games.id = game_id WHERE game_id = ? AND sequence = ?",
  );
  const inspect = statement(
    "SELECT sequence, record, completion FROM game_calls WHERE game_id = ? AND sequence > ? ORDER BY sequence LIMIT ?",
  );
  const completions = statement(
    "SELECT completed_at, completion FROM game_calls WHERE completed_at >= ? AND completed_at < ?",
  );
  const gameCompletions = statement(
    "SELECT completed_at, completion FROM game_calls WHERE game_id = ? AND completed_at IS NOT NULL",
  );

  type Window = { fromMs: number; toMs: number; groupBy: "world" | "day" };
  function* costRows(target: string | Window): Generator<CostRow> {
    const records =
      typeof target === "string"
        ? gameCompletions(target)
        : completions(target.fromMs, target.toMs);
    for (const record of records) {
      const day = new Date(Number(record.completed_at)).toISOString().split("T")[0]!;
      const { modelCalls } = JSON.parse(String(record.completion));
      for (const call of modelCalls) {
        yield {
          day,
          actorId: null,
          feature: call.feature,
          knownCostMicrousd: call.costUsd === null ? 0 : microdollars(call.costUsd),
          calls: 1,
          unknownCalls: call.costUsd === null ? 1 : 0,
          inputTokens: call.inputTokens,
          outputTokens: call.outputTokens,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          reasoningTokens: 0,
        };
      }
    }
  }

  const newsRow = first(
    "SELECT version, agreement FROM game_news WHERE game_id = ? AND viewer = ?",
  );
  const keepNews = statement(`
    INSERT INTO game_news VALUES (?, ?, 1, ?) ON CONFLICT (game_id, viewer) DO UPDATE
    SET version = version + 1, agreement = excluded.agreement
    WHERE agreement <> excluded.agreement
  `);
  const forgetNews = statement("DELETE FROM game_news WHERE game_id = ? AND viewer = ?");
  const signalCount = first(`
    SELECT count(*) AS used FROM game_news_signals
    WHERE game_id = ? AND viewer = ? AND decision ->> 'status' <> 'rejected'
  `);
  const signalRow = first(
    "SELECT version, decision FROM game_news_signals WHERE game_id = ? AND viewer = ? AND event_id = ?",
  );
  const keepSignal = statement(`
    INSERT INTO game_news_signals VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (game_id, viewer, event_id) DO UPDATE SET decision = excluded.decision
  `);
  const forgetSignals = statement("DELETE FROM game_news_signals WHERE game_id = ? AND viewer = ?");
  const newsOf = (id: string, viewer: string) => {
    const row = newsRow(id, viewer);
    return {
      version: Number(row?.version ?? 0),
      agreement: row ? (JSON.parse(String(row.agreement)) as NewsAgreement) : NO_NEWS,
      used: Number(signalCount(id, viewer)?.used),
    };
  };
  const callAudit = statement("INSERT INTO game_call_audit VALUES (?, ?, ?, ?, ?, ?)");
  return {
    key,
    /** What the games keep of brought photos and recordings, and the desk work still to do. */
    media,
    /**
     * Erases `item`'s words in game `id`, with each reported model input that may quote them, and
     * saves the journal and the world's rows `run` leaves when the item had become a thing, all in
     * one transaction. The deletion is not play: it logs no call and leaves the game's expiry as it was.
     */
    eraseMedia(
      id: string,
      item: { item: string; kind: "photo" | "sound"; viewer: string },
      world: { tenantId: string; worldId: string },
      run: (
        journal: GameEvent[],
      ) => { turns: number; journal: GameEvent[]; rows: GameRows } | undefined,
    ): boolean {
      return access((time) => {
        const game = inspectGame(id);
        if (typeof game?.state !== "string") return false;
        media.eraseWords(id, item.viewer, world, item, time);
        const saved = parsed(game.state);
        const next = run(saved.journal);
        if (!next) return false;
        // Only the journal and the rows change: how the game stands and each visitor's state are play's to write.
        const updated = stored({ ...saved, journal: next.journal });
        if (change(updated, next.turns, String(game.status), id, game.state).length !== 1)
          throw new Error("Game changed inside its transaction");
        keepRows(id, next.rows);
        return true;
      });
    },
    /**
     * Where the world's dealing of holdings stands, as the simulator's `dealt()` last said; kept
     * apart from any game, so a game retired or a store opened again never deals a hand twice.
     */
    dealt(): unknown {
      const row = db.query("SELECT position FROM dealer WHERE id = 1")[0];
      return typeof row?.position === "string" ? JSON.parse(row.position) : undefined;
    },
    /** Keeps where the world's dealing stands after a new game's deal. */
    keepDealt(position: unknown) {
      db.query(
        "INSERT INTO dealer VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET position = excluded.position",
        JSON.stringify(position),
      );
    },
    plays: (viewer: string) => access(() => !!plays(viewer)),
    /**
     * Retires expired games, their calls and call audits with them, and answers when the next
     * remaining game expires; undefined when none remains. A hosted store's alarm runs it, so a
     * store no request reaches any more (a superseded definition's) still retires its games.
     */
    expiry(): number | undefined {
      return access(() => {
        const next = first("SELECT min(expires_at) AS next FROM games")()?.next;
        return next === null || next === undefined ? undefined : Number(next);
      });
    },
    audit(viewer: string, gameId: string | null, operation: string, decision: "allow" | "deny") {
      audit(viewer, gameId, operation, decision);
    },
    /**
     * Stores a new game that `owner` started (its starter and first member, named `name`), unless
     * the world already holds its capacity of games. The trusted program `host` that started it for
     * the guest `subject` is kept so it can resume the game as that guest.
     */
    create(
      answer: GameAnswer,
      standing: GameStanding,
      owner: string,
      journal: GameEvent[],
      rows: GameRows,
      guest: boolean,
      call: Call,
      response: Response,
      name: string | null = null,
      host?: { host: string; subject: string },
    ) {
      const id = answer.gameId;
      const lifetime = (guest ? 14 : 365) * DAY_MS;
      const state = stored({ journal, visitors: { [owner]: freshVisitor() } });
      return access((time) => {
        if (
          !insert(
            id,
            owner,
            state,
            lifetime,
            time + lifetime,
            time,
            standing.turns,
            status(answer, standing),
            MAX_GAMES,
          ).length
        )
          return;
        putRows(id, rows);
        addMember(id, owner, name, time);
        if (host) addHost(id, host.host, host.subject);
        recordActivity(id);
        return log(id, owner, call, response);
      });
    },
    /** The guest subject and status of game `id` when the program `host` started it; undefined otherwise. */
    startedBy(id: string, host: string): { subject: string; status: string } | undefined {
      return access(() => {
        const row = programGame(id, host);
        if (!row) return undefined;
        return { subject: String(row.subject), status: String(row.status) };
      });
    },
    /** Whether the game already stored a call under `viewer`'s action ID `actionId`. */
    actionTaken(id: string, viewer: string, actionId: string): boolean {
      return access(() => taken(id, viewer, actionId));
    },
    inspectJournal(id: string) {
      const prior = access(() => inspectGame(id)?.state);
      if (typeof prior !== "string") return undefined;
      return parsed(prior).journal;
    },
    /**
     * The first answer the member's game stored under `actionId`, keeping `answer` (status 0) for
     * `request` when none is stored yet. A stored answer restarts the game's inactivity interval,
     * as reading it is the player's request.
     */
    actionAnswer(id: string, owner: string, actionId: string, request?: string, answer?: string) {
      return access((time) => {
        if (answer !== undefined && request !== undefined)
          keepToolAnswer(actionKey(owner, actionId), request, answer, id, owner);
        const row = storedAnswer(id, actionKey(owner, actionId), owner);
        if (!row) return undefined;
        const player = load(time, id, owner);
        if (player) recordActivity(id, player.status);
        return { request: String(row.request), status: Number(row.status), body: String(row.body) };
      });
    },
    /**
     * One step of the shared-play action the owner keys `key` (pendulum issue 1876), in one
     * transaction: only one call with a key runs at a time. `request` is the action's identity (a
     * digest, never its text). A key bound to another request is `reused`; a kept answer is
     * `answer`, whatever the step. `claim` makes `holder` the one call that runs it for
     * `GUEST_ACTION_CLAIM_MS` (`run`, with the command bytes kept so far), unless another holds an
     * unexpired claim (`running`). The holder's own steps pass only within its request lifetime,
     * `GUEST_ACTION_REQUEST_MS`: `bytes` keeps its command bytes unless some other than those it
     * `replaces` are kept, and answers the kept ones, and `check` answers `run` while it may still
     * observe; past that, or once another call took the claim over, either answers the key's state
     * instead. `answer` keeps the first answer and ends the claim; `release` ends the holder's claim
     * with none. With no step, the key is `running` while claimed, else `free`.
     */
    guestAction(owner: string, key: string, request: string, step: GuestActionStep = {}) {
      return db.transaction((): GuestActionState => {
        const time = now();
        // A key binds for the guest token's whole 365-day lifetime, so it never acts twice.
        forgetGuestActions(time - 365 * DAY_MS);
        const row = guestAction(owner, key);
        if (row && String(row.request) !== request) return { state: "reused" };
        if (row && row.answer !== null) return { state: "answer", answer: String(row.answer) };
        if ("answer" in step) {
          answerGuestAction(owner, key, request, step.answer, time);
          return { state: "answer", answer: step.answer };
        }
        const holder = row?.holder === null ? undefined : row?.holder;
        const running = holder !== undefined && Number(row?.claimed_until) > time;
        const kept = () => {
          const latest = guestAction(owner, key);
          return {
            ...(latest?.bytes != null && { bytes: String(latest.bytes) }),
            ...(latest?.listener != null && { listener: String(latest.listener) }),
          };
        };
        if ("claim" in step) {
          if (running) return { state: "running" };
          claimGuestAction(owner, key, request, step.claim, time + GUEST_ACTION_CLAIM_MS, time);
          return { state: "run", ...kept() };
        }
        // The holder works only within its request lifetime, a margin before its claim expires.
        const mine = (holding: string) =>
          holder === holding && Number(row?.claimed_until) - GUEST_ACTION_MARGIN_MS > time;
        if ("bytes" in step) {
          if (!mine(step.holder)) return { state: running ? "running" : "free" };
          keepGuestBytes(step.bytes, step.listener ?? null, owner, key, step.replaces ?? null);
          return { state: "run", ...kept() };
        }
        if ("check" in step)
          return mine(step.check) ? { state: "run" } : { state: running ? "running" : "free" };
        if ("release" in step && holder === step.release) {
          releaseGuestAction(owner, key, step.release);
          return { state: "free" };
        }
        return { state: running ? "running" : "free" };
      });
    },
    /** Whether the game already committed an action under `viewer`'s action ID. */
    acted(id: string, viewer: string, actionId: string) {
      return taken(id, viewer, actionId);
    },
    /** The member's saved journal, read without extending, recording or auditing anything. */
    peek(id: string, viewer: string) {
      return peekRecord(id, viewer)?.journal;
    },
    /** The member's view of the saved record, read as `peek` reads its journal. */
    peekRecord,
    turnPreferences(id: string, viewer: string, changes?: { pictures?: boolean; sound?: boolean }) {
      const read = (time: number) => {
        const row = preference(viewer, turnMedia, id, time);
        if (!row) return;
        const both = row.value === rowText("both");
        const pictures = changes?.pictures ?? (both || row.value === rowText("pictures"));
        const sound = changes?.sound ?? (both || row.value === rowText("sound"));
        if (changes) {
          if (!pictures && !sound) dropRow(id, turnMedia, viewer);
          else
            putRow(
              id,
              turnMedia,
              viewer,
              rowText(pictures ? (sound ? "both" : "pictures") : "sound"),
            );
        }
        return { pictures, sound };
      };
      return changes ? access(read) : read(now());
    },
    observe(id: string, owner: string, after: number | null) {
      const row = peekGame(id, owner, now());
      if (typeof row?.state !== "string") return undefined;
      const { journal, endings } = parsed(row.state);
      // Undo and restart restore play under the same id. A listener can see only
      // the first ending after its cursor and the journal up to that point.
      const end = after === null ? undefined : endings?.find(({ position }) => position > after);
      return {
        status: end?.status ?? String(row.status),
        journal: end ? journal.slice(0, end.position) : journal,
      };
    },
    /**
     * Runs one request of `owner`, a member of game `id` (or the world owner's inspection when
     * `inspector`, which sees the starter's view and writes nothing). `run` gets the caller's own
     * view; its `next` saves the shared journal and only the caller's own refusals and assists.
     */
    play(
      id: string,
      owner: string,
      inspector: boolean,
      actionId: string | null,
      request: string | null,
      run: (saved: RecordState) => {
        response?: Response;
        call: Call;
        next?: {
          answer: GameAnswer;
          standing: GameStanding;
          journal: GameEvent[];
          rows: GameRows;
          assists?: boolean;
        };
      },
    ): Response | undefined {
      return access((time) => {
        const player = load(time, id, owner);
        const inspected = player ? undefined : inspector ? inspectGame(id) : undefined;
        const prior = (player ?? inspected)?.state;
        if (typeof prior !== "string") return;
        if (actionId && taken(id, owner, actionId)) {
          if (player) recordActivity(id, player.status);
          return Response.json(
            { error: "duplicate-action" },
            { status: 409, headers: { "cache-control": "no-store" } },
          );
        }
        const state = visitorView(parsed(prior), player ? owner : String(inspected?.owner));
        const { response, call, next } = run(state);
        if (!player) return response;
        if (next) {
          const { answer, standing, journal, rows } = next;
          const assists = next.assists ?? state.assists;
          const refusal = next.assists === undefined ? (answer.refusal ?? null) : state.refusal;
          const refusals =
            next.assists === undefined && refusal ? [...state.refusals, refusal] : state.refusals;
          const visitor = { refusal, refusals, assists };
          if (!save(id, prior, player.status, owner, answer, standing, journal, rows, visitor))
            return Response.json(
              { error: "game-changed" },
              { status: 409, headers: { "cache-control": "no-store" } },
            );
        }
        recordActivity(id, player.status);
        return log(id, owner, call, response, actionId, request);
      });
    },
    /**
     * Issues an invitation to join game `id`, which only its leading visitor `caller` may do, valid for
     * `INVITATION_MS`. Only the invitation's SHA-256 digest is kept. `maximum` is the game's
     * visitor maximum. A game the simulator's standing finished (won, or at the turn limit) is
     * stored as not playing and takes nobody more, as the simulator refuses. Outstanding invitations never exceed the
     * open seats: when they already fill them, the oldest is withdrawn first. Undefined for an
     * unknown game.
     */
    async invite(
      id: string,
      caller: string,
      maximum: number,
    ): Promise<
      | { invitation: string; expiresAt: number }
      | "not-starter"
      | "single-visitor"
      | "game-full"
      | "game-finished"
      | undefined
    > {
      const invitation = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
      const digest = await secretDigest(invitation);
      return access((time) => {
        const game = starter(id);
        if (!game) return undefined;
        if (leader(id) !== caller) return "not-starter";
        if (maximum <= 1) return "single-visitor";
        // A won game, or one at the turn limit, takes nobody more.
        if (game.status !== "playing") return "game-finished";
        const open = maximum - memberRows(id).length;
        if (open <= 0) return "game-full";
        const pending = outstanding(id);
        for (const { digest: oldest } of pending.slice(0, Math.max(0, pending.length - open + 1)))
          forgetInvitation(oldest!);
        const expiresAt = time + INVITATION_MS;
        keepInvitation(digest, id, time, expiresAt);
        return { invitation, expiresAt };
      });
    },
    /** Withdraws an unused invitation to game `id`, which only its leading visitor `caller` may do. */
    async withdraw(
      id: string,
      caller: string,
      invitation: string,
    ): Promise<"ok" | "not-starter" | "unknown-invitation" | undefined> {
      const digest = await secretDigest(invitation);
      return access(() => {
        const game = starter(id);
        if (!game) return undefined;
        if (leader(id) !== caller) return "not-starter";
        return withdrawInvitation(digest, id).length ? "ok" : "unknown-invitation";
      });
    },
    /**
     * Joins `viewer` to the game an unused, unexpired `invitation` opens, in one transaction.
     * `run` gets the joiner's (fresh) view of the game and its id, and decides the join; its
     * `next` uses the invitation, adds `viewer` as a member named `next.name`, saves the journal,
     * refreshes the game and logs `call` with `response`. Without `next` nothing is written and
     * `response` is answered. A used, withdrawn, expired or unknown invitation is
     * `invitation-refused`; a finished game is `game-finished`; a caller already in the game is
     * `already-member` and the invitation stays unused.
     */
    async join(
      invitation: string,
      viewer: string,
      run: (
        saved: RecordState,
        gameId: string,
      ) => {
        response: Response;
        call: Call;
        next?: {
          answer: GameAnswer;
          standing: GameStanding;
          journal: GameEvent[];
          rows: GameRows;
          name: string | null;
        };
      },
    ): Promise<Response | "invitation-refused" | "already-member" | "game-finished"> {
      const digest = await secretDigest(invitation);
      return access((time) => {
        const found = invitationGame(digest)?.game_id;
        if (typeof found !== "string") return "invitation-refused";
        const game = inspectGame(found);
        if (typeof game?.state !== "string") return "invitation-refused";
        if (isMember(found, viewer)) {
          // The member's request keeps the game alive; the invitation stays unused.
          const player = load(time, found, viewer);
          if (player) recordActivity(found, player.status);
          return "already-member";
        }
        // A finished game says so: its invitation is still unused, but nobody more joins.
        if (game.status !== "playing") return "game-finished";
        const prior = game.state;
        const { response, call, next } = run(visitorView(parsed(prior), viewer), found);
        if (!next) return response;
        forgetInvitation(digest);
        addMember(found, viewer, next.name, time);
        if (
          !save(
            found,
            prior,
            game.status,
            viewer,
            next.answer,
            next.standing,
            next.journal,
            next.rows,
            freshVisitor(),
          )
        )
          throw new Error("Game changed inside its transaction");
        load(time, found, viewer);
        recordActivity(found, game.status);
        return log(found, viewer, call, response);
      });
    },
    /**
     * Issues the guest `viewer` a pass, valid for `PASS_MS`: words that carry them, `subject` of
     * the guest issuer, into another app, in game `id` or (null) the shared space. A new pass
     * replaces their last. Only digests are kept, of the words and of the `token` that asked.
     * Undefined when they are not in that game, or their token ended meanwhile.
     */
    async issuePass(
      { viewer, subject, id }: { viewer: string; subject: string; id: string | null },
      token: { credential: string; expiresAt: number },
    ): Promise<{ pass: string; expiresAt: number } | undefined> {
      const pass = passWords();
      const [digest, asking] = await Promise.all([
        secretDigest(pass),
        tokenDigest(token.credential),
      ]);
      return passAccess((time) => {
        if (ended(asking)) return undefined;
        if (id !== null) {
          const player = load(time, id, viewer);
          if (!player) return undefined;
          recordActivity(id, player.status);
        }
        const expiresAt = time + PASS_MS;
        keepPass(viewer, digest, subject, id, asking, token.expiresAt, expiresAt);
        return { pass, expiresAt };
      });
    },
    /** The guest an unused, unexpired pass carries, and into which game; using nothing. */
    async passHolder(
      pass: string,
    ): Promise<{ subject: string; viewer: string; id: string | null } | undefined> {
      const digest = await secretDigest(spokenWords(pass));
      return passAccess(() => {
        const row = passOf(digest);
        if (!row) return undefined;
        const id = row.game_id === null ? null : String(row.game_id);
        return { subject: String(row.subject), viewer: String(row.viewer), id };
      });
    },
    /**
     * Uses a pass once, in one transaction, and with `endOld` ends the token that asked for it.
     * A game's pass is answered by `run` from its visitor's own view, logged as their call. A used,
     * expired or unknown pass, or one to a game its visitor is no longer in, is undefined.
     */
    async usePass(
      pass: string,
      endOld: boolean,
      run: (saved?: RecordState) => { response: Response; call: Call },
    ): Promise<Response | undefined> {
      const digest = await secretDigest(spokenWords(pass));
      return passAccess((time) => {
        const row = passOf(digest);
        if (!row) return undefined;
        const viewer = String(row.viewer);
        const id = row.game_id === null ? undefined : String(row.game_id);
        const player = id === undefined ? undefined : load(time, id, viewer);
        if (id !== undefined && typeof player?.state !== "string") return undefined;
        const { response, call } = run(player && visitorView(parsed(String(player.state)), viewer));
        forgetPass(digest);
        if (endOld) endToken(row.token!, row.token_expires_at!);
        if (id === undefined || !player) return response;
        recordActivity(id, player.status);
        return log(id, viewer, call, response);
      });
    },
    /** Whether its visitor ended this guest token as they carried on in another app. */
    async tokenEnded(credential: string): Promise<boolean> {
      return !!ended(await tokenDigest(credential));
    },
    /** The members of game `id` in join order, the starter first; empty for an unknown game. */
    members(id: string): { viewer: string; name: string | null }[] {
      return access(() =>
        memberRows(id).map((row) => ({
          viewer: String(row.viewer),
          name: row.name === null ? null : String(row.name),
        })),
      );
    },
    /**
     * Whether `viewer` is a member of game `id`, and whether it leads the game (its earliest present
     * member); undefined if neither. A member's request (an invitation's issue or withdrawal)
     * refreshes the game as play does.
     */
    membership(id: string, viewer: string): { leads: boolean } | undefined {
      return access((time) => {
        const player = load(time, id, viewer);
        if (!player) return undefined;
        recordActivity(id, player.status);
        return { leads: leader(id) === viewer };
      });
    },
    /**
     * A member `caller` of game `id` leaves, or removes another, in one transaction. `run` gets the
     * caller's view and decides; its `next` saves the journal, forgets the `departed` visitor's own
     * state and membership, so their token reaches the game no more, and logs `call` with
     * `response`. Undefined when `caller` is not a member.
     */
    depart(
      id: string,
      caller: string,
      run: (saved: RecordState) => {
        response: Response;
        call: Call;
        next?: {
          answer: GameAnswer;
          standing: GameStanding;
          journal: GameEvent[];
          rows: GameRows;
          departed: string;
        };
      },
    ): Response | undefined {
      return access((time) => {
        const player = load(time, id, caller);
        if (typeof player?.state !== "string") return undefined;
        const prior = player.state;
        const parsedState = parsed(prior);
        const { response, call, next } = run(visitorView(parsedState, caller));
        if (next) {
          const own = parsedState.visitors[caller] ?? freshVisitor();
          const { answer, standing, journal, rows, departed } = next;
          if (
            !save(id, prior, player.status, caller, answer, standing, journal, rows, own, departed)
          )
            throw new Error("Game changed inside its transaction");
          forgetMember(id, departed);
          dropRow(id, turnMedia, departed);
          forgetNews(id, departed);
          forgetSignals(id, departed);
        }
        recordActivity(id, player.status);
        return log(id, caller, call, response);
      });
    },
    /**
     * `viewer`'s own agreement to be told of news in game `id`, after making `change` when given;
     * the plain reason when it cannot be made, undefined when they are not a member. It lives beside
     * the game, never in its journal or call records, and goes when the game or its member does.
     */
    news(
      id: string,
      viewer: string,
      offered: readonly NewsKind[],
      change?: NewsChange,
    ): { agreement: NewsAgreement; used: number } | string | undefined {
      return access((time) => {
        const player = load(time, id, viewer);
        if (!player) return undefined;
        recordActivity(id, player.status);
        if (change) {
          const { agreement, used } = newsOf(id, viewer);
          const next = changedNews(agreement, change, offered, used);
          if (typeof next === "string") return next;
          keepNews(id, viewer, JSON.stringify(next));
        }
        const { agreement, used } = newsOf(id, viewer);
        return { agreement, used };
      });
    },
    /**
     * Whether the world may tell `viewer` now that `eventId`, news of `kind`, happened while they
     * were away. The engine's delivery policy decides, reading their agreement as its consent.
     * Approved and delayed signals count toward the limit; ask again with the same `eventId` to
     * settle a delayed one, which is refused for good if the agreement changed since it was held.
     * A settled one answers `deduplicated` when asked again, so it is sent once. `handle` comes only
     * with an approval under the agreement as it stands.
     */
    signal(
      id: string,
      viewer: string,
      kind: NewsKind,
      eventId: string,
    ): DeliveryDecision & {
      disposition: "recorded" | "deduplicated";
      handle: string | null;
    } {
      return access((time) => {
        const { agreement, version, used } = newsOf(id, viewer);
        const held = signalRow(id, viewer, eventId);
        const before = held && (JSON.parse(String(held.decision)) as DeliveryDecision);
        const asked = held ? Number(held.version) : version;
        const handleFor = ({ status }: DeliveryDecision) =>
          status === "approved" && asked === version ? agreement.handle : null;
        if (before && before.status !== "delayed")
          return { ...before, disposition: "deduplicated", handle: handleFor(before) };
        let decision = evaluateDeliveryPolicy(
          {
            policyVersion: "delivery-policy-v1",
            reason: { kind: "subscription", id: eventId },
            consentVersion: asked,
            urgency: "normal",
            quietHoursBehavior: "delay",
          },
          version ? newsConsent(agreement, kind, version, used) : undefined,
          new Date(time),
        );
        if (decision.status !== "rejected" && !before && used >= agreement.limit)
          decision = { ...decision, status: "rejected", reason: "budget_exhausted" };
        if (before || decision.status !== "rejected")
          keepSignal(id, viewer, eventId, asked, JSON.stringify(decision));
        return { ...decision, disposition: "recorded", handle: handleFor(decision) };
      });
    },
    complete(
      id: string,
      owner: string,
      target: string | number,
      value: ReturnType<typeof completion>,
    ) {
      return access((time) => {
        if (!owns(id, owner)) return "unknown-game";
        if (!value) return "invalid-completion";
        const sequence =
          typeof target === "number" ? target : actionSequence(id, owner, target)?.sequence;
        // Only the visitor who made a call completes it.
        if (typeof sequence !== "number" || !callOf(id, sequence, owner)) return "unknown-call";
        const kept = media.reported(id, owner, sequence, JSON.stringify(value));
        if (finish(kept, time, id, sequence).length) return sequence;
        return exists(id, sequence) ? "call-completed" : "unknown-call";
      });
    },
    events(viewer: string, { type, idleSeconds, after }: GameEventQuery) {
      return access((time) => {
        audit(viewer, null, "list", "allow");
        const head = {
          sequence: Number(first("SELECT max(sequence) AS head FROM game_activity")()?.head ?? 0),
          at: time,
        };
        if (!after) return { next: head, events: [] };
        // Idle events are ordered by deadline, breaking ties by immutable sequence.
        // Closed intervals still count if activity resumed after the deadline.
        const delay = (idleSeconds ?? 0) * 1000;
        const rows =
          type === "game.idle"
            ? db.query(
                `SELECT game_id, sequence, active_at FROM game_activity
              WHERE playing = 1 AND (active_at, sequence) > (?, ?) AND active_at <= ?
                AND (closed_at IS NULL OR closed_at - active_at >= ?)
              ORDER BY active_at, sequence LIMIT ?`,
                after.at - delay,
                after.sequence,
                time - delay,
                delay,
                GAME_EVENT_PAGE,
              )
            : db.query(
                `SELECT game_id, sequence, active_at FROM game_activity
              WHERE ${type === "game.started" ? "started" : "won"} = 1 AND sequence > ?
              ORDER BY sequence LIMIT ?`,
                after.sequence,
                GAME_EVENT_PAGE,
              );
        const events = rows.map((row) => ({
          gameId: String(row.game_id),
          sequence: Number(row.sequence),
          at: Number(row.active_at) + delay,
        }));
        const last = events.at(-1);
        const next =
          events.length === GAME_EVENT_PAGE && last
            ? { sequence: last.sequence, at: last.at }
            : head;
        return { next, events };
      });
    },
    async list(viewer: string, limit: number, cursor?: { time: number; id: string }) {
      const { games, nextCursor } = access(() => {
        audit(viewer, null, "list", "allow");
        const time = cursor?.time ?? null;
        const rows = summaries(time, time, cursor?.id ?? null, limit + 1);
        const games = rows.slice(0, limit).map((row) => {
          const gameId = String(row.id);
          const totals = costTotals(costRows(gameId), "world");
          if (!("total" in totals)) throw new Error("Expected per-game total");
          const { knownCostMicrousd, unknownCalls } = totals.total;
          return {
            gameId,
            startedAtMs: Number(row.started_at),
            lastActiveAtMs: Number(row.active_at),
            turn: Number(row.turn),
            status: String(row.status),
            owner: String(row.owner),
            cost: { knownCostMicrousd, unknownCalls },
          };
        });
        const last = games.at(-1);
        const nextCursor =
          rows.length > limit && last ? `${last.lastActiveAtMs}.${last.gameId}` : null;
        return { games, nextCursor };
      });
      return {
        games: await Promise.all(
          games.map(async ({ owner, cost, ...game }) => ({
            ...game,
            playerPseudonym: await pseudonym(owner),
            cost,
          })),
        ),
        nextCursor,
      };
    },
    costs(target: string | Window, viewer: string) {
      return access(() => {
        const id = typeof target === "string" ? target : null;
        const found = id === null || !!inspectGame(id);
        audit(viewer, id, "costs", found ? "allow" : "deny");
        if (!found) return;
        return costTotals(costRows(target), typeof target === "string" ? "world" : target.groupBy);
      });
    },
    denyInspection(id: string, viewer: string, operation: "calls" | "copy" | "costs") {
      access(() => audit(viewer, id, operation, "deny"));
    },
    prompt(
      entry: { gameId: string; callId: string },
      viewer: string,
      ceiling: { conversation: boolean; privateCognition: boolean } | undefined,
    ) {
      return access(() => {
        const { gameId, callId } = entry;
        const [sequence, ordinal] = callId.split(".").map(Number);
        const row = ceiling && prompt(gameId, sequence!);
        const model = row?.completion
          ? completion(JSON.parse(String(row.completion)))?.modelCalls[ordinal! - 1]
          : undefined;
        if (!row || !model?.input || !ceiling) {
          audit(viewer, gameId, `prompt:${callId}`, "deny");
          return;
        }
        const { privacyClass, text } = model.input;
        const withheldReason = !ceiling.conversation
          ? "conversation"
          : privacyClass === "private_cognition" && !ceiling.privateCognition
            ? "private_cognition"
            : null;
        audit(viewer, gameId, `prompt:${callId}`, withheldReason ? "withheld" : "allow");
        const { wordLength }: Call = JSON.parse(String(row.record));
        const runId = `private:${gameId}:${callId}`;
        // The client reports one atomic receipt. Only its completion time is authoritative.
        const receiptTime = new Date(Number(row.completed_at)).toISOString();
        return {
          runId,
          sessionId: gameId,
          actorId: "private-game",
          principalId: String(row.owner),
          personaId: "private-game",
          activation: "private_game_call",
          inputMessageId: String(sequence),
          parentRunId: null,
          parentStep: null,
          rootRunId: runId,
          model: model.servedModel,
          promptVersion: "1",
          inputRevision: sequence!,
          status: "completed",
          outcomeCode: null,
          turn: sequence!,
          summary: model.feature,
          stepCount: 0,
          steps: [],
          startedAt: receiptTime,
          endedAt: receiptTime,
          prompt: { artifactId: callId, privacyClass, text: withheldReason ? null : text },
          withheldReason,
          wordLength,
        } satisfies RunView;
      });
    },
    inspect(id: string, principal: string, conversation: boolean, after: number, limit: number) {
      return access((time) => {
        if (!db.query("SELECT 1 FROM games WHERE id = ?", id).length) return;
        const calls = inspect(id, after, limit).map((row) => {
          const call: Call = JSON.parse(String(row.record));
          const result =
            row.completion === null
              ? { answerBytes: null, elapsedMs: null, modelCalls: [] }
              : completion(JSON.parse(String(row.completion)));
          if (!result) throw new Error("Invalid stored private game completion");
          return {
            sequence: row.sequence,
            ...call,
            ...result,
            modelCalls: result.modelCalls.map(({ input: _input, ...metrics }, index) => ({
              ...metrics,
              callId: `${row.sequence}.${index + 1}`,
            })),
            words: conversation || call.words === null ? call.words : "redacted",
          };
        });
        callAudit(id, principal, time, after, limit, Number(conversation));
        return calls;
      });
    },
  };
}
