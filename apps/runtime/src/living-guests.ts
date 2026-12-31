import { decodeCanonicalNode } from "@clockgrove/contracts";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { base64url } from "jose";
import { now } from "./clock.js";
import type { GuestActions, VisitorSql } from "./guest-actions.js";
import type { RequestAdmissionEnvironment } from "./request-admission.js";
export type Town = { tenantId: string; worldId: string; timelineId: string; spaceId: string };
export interface GuestLedger {
  guestAction(
    ...args: Parameters<GuestActions["guestAction"]>
  ): Promise<ReturnType<GuestActions["guestAction"]>>;
  retireActions(digests: string[]): Promise<void>;
  key: string;
  /** Local saves invalidate private credentials independently of the town signing key. */
  readonly privateGeneration?: string;
  homes(): Town[];
  ended(digest: string): Promise<boolean>;
  end(digest: string, expires: number): Promise<void>;
}
export type GuestSql = (sql: string, ...values: (string | number)[]) => Record<string, unknown>[];

// One installation owns the signing key. A town stays discoverable for the lifetime of its worlds.
export function guestLedger(query: GuestSql, actions: GuestActions): GuestLedger {
  query(
    "CREATE TABLE IF NOT EXISTS signing (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT NOT NULL)",
  );
  query("CREATE TABLE IF NOT EXISTS homes (world TEXT PRIMARY KEY, scope TEXT NOT NULL)");
  query("CREATE TABLE IF NOT EXISTS revoked (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
  query("CREATE INDEX IF NOT EXISTS revoked_expiry ON revoked(expires)");
  query(
    "INSERT OR IGNORE INTO signing VALUES(1,?)",
    base64url.encode(crypto.getRandomValues(new Uint8Array(32))),
  );
  const key = query("SELECT secret FROM signing WHERE id=1")[0]?.secret;
  if (typeof key !== "string") throw new Error("Missing guest signing key");
  return {
    key,
    async guestAction(...args) {
      return actions.guestAction(...args);
    },
    async retireActions(digests) {
      actions.retireActions(digests);
    },
    homes: () =>
      query("SELECT scope FROM homes").map((row) => JSON.parse(String(row.scope)) as Town),
    async ended(digest) {
      return query("SELECT 1 FROM revoked WHERE digest=?", digest).length > 0;
    },
    async end(digest, expires) {
      query("DELETE FROM revoked WHERE expires<=?", now());
      query("INSERT OR IGNORE INTO revoked VALUES(?,?)", digest, expires);
    },
  };
}
export function recordHome(query: GuestSql, scope: Town) {
  query("INSERT OR IGNORE INTO homes VALUES(?,?)", scope.worldId, JSON.stringify(scope));
}
export async function tokenDigest(token: string) {
  const bytes = new TextEncoder().encode(token.slice(0, token.lastIndexOf(".")));
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/**
 * Where `scripts/ci/deploy.mjs` publishes a definition in `ASSETS_BUCKET`: by its sha256, so each
 * Worker version reads the one its own `PRIVATE_GAME_DEFINITION` names, and a rollback to an earlier
 * version restores that version's game with it.
 */
export const privateGameDefinitionKey = (digest: string) => `private-games/${digest}.json`;
export const DIGEST_HEADER = "clockgrove-private-game-digest";

export interface PrivateGameBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export interface GuestEnvironment extends RequestAdmissionEnvironment {
  readonly RUNTIME_ORIGIN?: string;
  readonly ASSETS_BUCKET?: PrivateGameBucket;
  /** The digest of the definition this Worker version serves; unset, it serves none. */
  readonly PRIVATE_GAME_DEFINITION?: string;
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

export async function readGuestDefinition<Definition>(
  env: GuestEnvironment,
  digest: string,
): Promise<Definition | Response> {
  const origin = env.RUNTIME_ORIGIN;
  const object = await env.ASSETS_BUCKET?.get(privateGameDefinitionKey(digest));
  if (!origin || !object) return json({ error: "private-games-not-served" }, 404);
  const bytes = await object.arrayBuffer();
  if ((await sha256Hex(bytes)) !== digest)
    return json({ error: "private-game-definition-mismatch" }, 503);
  const definition = decodeCanonicalNode(JSON.parse(new TextDecoder().decode(bytes))) as Definition;

  return definition;
}

/** What the store keeps of an invitation, a pass or an ended token: its SHA-256 digest. */
export async function secretDigest(secret: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return base64url.encode(new Uint8Array(digest));
}

/**
 * How long a pass stays usable (issue 2087): time to open another app and type a few words, and no
 * more, since the words alone carry the visitor.
 */
const PASS_MS = 10 * 60 * 1000;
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

/** Run each change in the same transaction as the destination's membership check. */
export function openGuestPasses(
  db: VisitorSql,
  access: <T>(run: (time: number) => T) => T,
  canIssue: (time: number, id: string, viewer: string) => boolean,
) {
  db.exec(`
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
  `);
  const ended = (digest: string) =>
    db.query("SELECT 1 FROM ended_tokens WHERE digest = ?", digest)[0];
  const passOf = (digest: string) =>
    db.query("SELECT * FROM guest_passes WHERE digest = ?", digest)[0];
  const forgetPass = (digest: string) =>
    db.query("DELETE FROM guest_passes WHERE digest = ?", digest);
  /** `access`, with every pass and ended token past its time forgotten first. */
  const passAccess = <T>(run: (time: number) => T): T =>
    access((time) => {
      db.query("DELETE FROM guest_passes WHERE expires_at <= ?", time);
      db.query("DELETE FROM ended_tokens WHERE expires_at <= ?", time);
      return run(time);
    });

  return {
    /** A living pass already names its destination. */
    retirePasses(belongs: (subject: string) => boolean) {
      passAccess(() => {
        // The only candidates are unused living passes from the last ten minutes.
        for (const row of db.query(
          "SELECT subject, digest FROM guest_passes WHERE game_id IS NULL",
        ))
          if (belongs(String(row.subject))) forgetPass(String(row.digest));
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

        if (id !== null && !canIssue(time, id, viewer)) return undefined;
        const expiresAt = time + PASS_MS;
        db.query(
          "INSERT OR REPLACE INTO guest_passes VALUES (?, ?, ?, ?, ?, ?, ?)",
          viewer,
          digest,
          subject,
          id,
          asking,
          token.expiresAt,
          expiresAt,
        );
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
     * Consumes a pass once. For living transfers the caller must finish any requested token
     * revocation after writing the receipt. Game transfers finish in this transaction.
     * A game's pass is answered by `run` from its visitor's own view, logged as their call. A used,
     * expired or unknown pass, or one to a game its visitor is no longer in, is undefined.
     */
    async usePass(
      pass: string,
      endOld: boolean,
      run: (time: number, id: string | undefined, viewer: string) => Response | undefined,
    ): Promise<
      | {
          response: Response;
          revoked?: { digest: string; expires: number };
          endAfterReceipt?: () => void;
        }
      | undefined
    > {
      const digest = await secretDigest(spokenWords(pass));
      return passAccess((time) => {
        const row = passOf(digest);
        if (!row) return undefined;
        const viewer = String(row.viewer);
        const id = row.game_id === null ? undefined : String(row.game_id);

        const response = run(time, id, viewer);
        if (!response) return undefined;
        forgetPass(digest);
        const revoked = endOld
          ? { revoked: { digest: String(row.token), expires: Number(row.token_expires_at) } }
          : {};
        const end = () =>
          db.query(
            "INSERT OR IGNORE INTO ended_tokens VALUES (?, ?)",
            row.token!,
            row.token_expires_at!,
          );
        if (id === undefined) {
          return {
            response,
            ...revoked,
            ...(endOld && { endAfterReceipt: () => passAccess(end) }),
          };
        }
        if (endOld) end();
        return { ...revoked, response };
      });
    },
    /** Whether its visitor ended this guest token as they carried on in another app. */
    digestEnded(digest: string) {
      return !!ended(digest);
    },
  };
}
