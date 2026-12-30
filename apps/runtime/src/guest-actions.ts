// Keyed living play belongs to the installation across published definitions.
type SqlValue = string | number | null;
export interface VisitorSql {
  exec(sql: string): void;
  query(sql: string, ...params: SqlValue[]): Record<string, SqlValue>[];
  transaction<T>(run: () => T): T;
}
const DAY_MS = 24 * 60 * 60 * 1000;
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
  | { release: string; held?: boolean };
export type GuestActionState =
  | { state: "reused" | "running" | "free" }
  | { state: "answer"; answer: string }
  | { state: "run"; createdAt?: number; bytes?: string; listener?: string };

export function openGuestActions(db: VisitorSql, now: () => number) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_actions (
      owner TEXT NOT NULL, key TEXT NOT NULL, request TEXT NOT NULL, bytes TEXT,
      listener TEXT, answer TEXT, holder TEXT, claimed_until INTEGER, created_at INTEGER NOT NULL,
      PRIMARY KEY (owner, key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_actions_created ON guest_actions(created_at);
`);
  const statement =
    (sql: string) =>
    (...params: SqlValue[]) =>
      db.query(sql, ...params);
  const first =
    (sql: string) =>
    (...params: SqlValue[]): Record<string, SqlValue> | undefined =>
      db.query(sql, ...params)[0];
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
  const releaseHeldAction = statement(
    "UPDATE guest_actions SET bytes = NULL, listener = NULL, holder = NULL, claimed_until = NULL WHERE owner = ? AND key = ? AND holder = ?",
  );
  const releaseGuestAction = statement(
    "UPDATE guest_actions SET holder = NULL, claimed_until = NULL WHERE owner = ? AND key = ? AND holder = ?",
  );
  const guestAction = first(
    "SELECT request, bytes, listener, answer, holder, claimed_until, created_at FROM guest_actions WHERE owner = ? AND key = ?",
  );

  return {
    retireActions(digests: string[]) {
      db.transaction(() => {
        for (const digest of digests) {
          db.query("DELETE FROM guest_actions WHERE owner GLOB ?", digest + ":*");
        }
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
          // Expiry can remove a claim while its caller is away.
          if (!row) return { state: "free" };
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
          return { state: "run", createdAt: Number(row?.created_at ?? time), ...kept() };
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
          (step.held ? releaseHeldAction : releaseGuestAction)(owner, key, step.release);
          return { state: "free" };
        }
        return { state: running ? "running" : "free" };
      });
    },
  };
}
export type GuestActions = ReturnType<typeof openGuestActions>;
