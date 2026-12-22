import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { VerifiedExternalIdentity } from "@clockgrove/application";
import type { Narrator } from "@clockgrove/contracts";
import {
  type CaveChooser,
  type CaveRecord,
  createPrivateGameWorld,
  type GameAction,
  type GameAnswer,
  type PrivateGameDefinition,
  type SharedMember,
} from "@clockgrove/simulator";
import { firstMoves } from "../src/first-moves.js";
import { playerAnswer } from "../src/private-game-view.js";
import { ACTION_ID, action, feedQuery, sentTexts } from "../src/private-games.js";
import {
  authoredSensitiveValues,
  SENSITIVE_TEXT_STATUS,
  screenSensitiveText,
  sensitiveTextRefusal,
} from "../src/sensitive-text.js";
import {
  composeIssuerPorts,
  type IdentityLinkResolver,
  type TrustedIssuerSetting,
  TrustedIssuers,
} from "../src/trusted-issuers.js";

// A shared board lasts a year since its last turn, as an owner's game does (private-game-store.ts).
const LIFETIME = 365 * 24 * 60 * 60 * 1000;
const MAX_BODY = 8 * 1024; // private-games.ts MAX_BODY

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const buffer = new Uint8Array(MAX_BODY);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > buffer.length) {
      await reader.cancel();
      return undefined;
    }
    buffer.set(value, size);
    size += value.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
}

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

/**
 * A cave's one shared board for signed-in members, served on `/v1/private-games` with the
 * private-game protocol's actions, answers, refusal codes and perception feed. Each visitor's
 * treasures renew on their first accepted turn when the pack's renewal rule says so.
 */
export function openCaveBoard(options: {
  directory: string;
  definition: PrivateGameDefinition & { readonly policy: { readonly narrator?: Narrator } };
  now: () => number;
  issuers: readonly TrustedIssuerSetting[];
  keys: Readonly<Record<string, string>>;
}) {
  const { directory, definition, now } = options;
  const { narrator } = definition.policy;
  const issuer = { issue: () => ({ gameId: randomUUID(), guestId: randomUUID() }) };
  const boards = createPrivateGameWorld(definition, issuer).sharedCave(issuer);
  let authored: ReadonlySet<string> | undefined;
  const authoredValues = () => (authored ??= authoredSensitiveValues(definition));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "caves.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS caves (
    board TEXT PRIMARY KEY, game TEXT NOT NULL, guest TEXT, journal TEXT NOT NULL, expires INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS cave_actions (
    game TEXT NOT NULL, action TEXT NOT NULL, PRIMARY KEY (game, action)
  )`);
  // Each member who came to the board before a turn of their own, at the journal size then,
  // so a rebuilt board feeds them what they perceived since.
  db.exec(`CREATE TABLE IF NOT EXISTS cave_members (
    game TEXT NOT NULL, subject TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (game, subject)
  )`);
  // Turns on the board run one at a time; feed readers wait for the next stored turn.
  let active: Promise<void> = Promise.resolve();
  const waiters = new Set<() => void>();
  let closing = false;
  // Counts stored turns, so a reader whose read raced a turn reads again instead of waiting.
  let revision = 0;
  function notify() {
    revision++;
    for (const wake of [...waiters]) wake();
  }
  function nextTurn(ms: number) {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      waiters.add(wake);
    });
  }

  function load(create: boolean) {
    db.prepare("DELETE FROM caves WHERE expires <= ?").run(now());
    const saved = db.prepare("SELECT game, journal FROM caves WHERE board = 'shared'").get();
    if (!saved && !create) return undefined;
    const records: CaveRecord[] = saved ? JSON.parse(String(saved.journal)) : [];
    const gameId = saved ? String(saved.game) : randomUUID();
    const members = db
      .prepare("SELECT subject, at FROM cave_members WHERE game = ?")
      .all(gameId)
      .map((row) => ({ subject: String(row.subject), at: Number(row.at) }));
    return { gameId, records, members, saved: saved ? String(saved.journal) : undefined };
  }

  function enrol(gameId: string, members: readonly SharedMember[]) {
    const insert = db.prepare("INSERT OR IGNORE INTO cave_members VALUES (?, ?, ?)");
    for (const { subject, at } of members) insert.run(gameId, subject, at);
  }

  /**
   * Use an action ID on a turn that stored nothing, as a refused one: "duplicate" when another
   * turn used it first.
   */
  function claim(gameId: string, actionId: string): "saved" | "duplicate" {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (used(gameId, actionId)) {
        db.exec("ROLLBACK");
        return "duplicate";
      }
      db.prepare("INSERT INTO cave_actions VALUES (?, ?)").run(gameId, actionId);
      db.exec("COMMIT");
      return "saved";
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function used(gameId: string, actionId: string) {
    return !!db
      .prepare("SELECT 1 FROM cave_actions WHERE game = ? AND action = ?")
      .get(gameId, actionId);
  }

  /** Refresh a live board's lifetime on an authorized access; false once it is gone. */
  function touch(gameId: string) {
    const time = now();
    return (
      db
        .prepare("UPDATE caves SET expires = ? WHERE board = 'shared' AND game = ? AND expires > ?")
        .run(time + LIFETIME, gameId, time).changes === 1
    );
  }

  function save(
    gameId: string,
    journal: readonly CaveRecord[],
    prior: string | undefined,
    actionId?: string | null,
  ): "saved" | "changed" | "duplicate" {
    // Never hold a SQLite write lock over a model call. Another host may have advanced,
    // expired or replaced the board while a character chose.
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      const current = db
        .prepare("SELECT game, journal, expires FROM caves WHERE board = 'shared'")
        .get();
      const same = current
        ? prior !== undefined &&
          String(current.game) === gameId &&
          String(current.journal) === prior &&
          Number(current.expires) > time
        : prior === undefined;
      if (!same) {
        db.exec("ROLLBACK");
        return "changed";
      }
      if (actionId) {
        if (used(gameId, actionId)) {
          db.exec("ROLLBACK");
          return "duplicate";
        }
        db.prepare("INSERT INTO cave_actions VALUES (?, ?)").run(gameId, actionId);
      }
      if (!current) {
        db.prepare("DELETE FROM cave_actions WHERE game <> ?").run(gameId);
        db.prepare("DELETE FROM cave_members WHERE game <> ?").run(gameId);
      }
      db.prepare("INSERT OR REPLACE INTO caves VALUES ('shared', ?, NULL, ?, ?)").run(
        gameId,
        JSON.stringify(journal),
        time + LIFETIME,
      );
      db.exec("COMMIT");
      return "saved";
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return {
    close() {
      closing = true;
      notify();
      db.close();
    },
    bind(
      resolveIdentity: IdentityLinkResolver,
      authorize: (identity: VerifiedExternalIdentity) => Promise<string | undefined>,
      choose?: (actor: string) => CaveChooser,
    ) {
      const verifier = new TrustedIssuers(
        composeIssuerPorts(JSON.stringify(options.issuers), JSON.stringify(options.keys), "local"),
        resolveIdentity,
      );
      // A feed wait's deadline is fixed once, when the request first arrives, and carried in
      // this closure: the binding takes one argument, as Miniflare passes its own second one.
      async function handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        return serve(request, now() + (feedQuery(url.searchParams)?.waitMs ?? 0));
      }
      async function serve(request: Request, deadline: number): Promise<Response> {
        const url = new URL(request.url);
        const path = url.pathname;
        if (request.method === "GET" && path === "/internal/guest-narrator")
          return reply({ narrator: narrator ?? null });
        const start = request.method === "POST" && path === "/v1/private-games";
        const route = /^\/v1\/private-games\/([^/]+)(?:\/([^/]+))?$/u.exec(path);
        const operation = start ? "start" : (route?.[2] ?? "answer");
        const known =
          start ||
          (route &&
            ((request.method === "POST" && operation === "act") ||
              (request.method === "GET" && ["answer", "perceptions", "why"].includes(operation))));
        if (!known) return reply({ error: "unknown-route" }, 404);
        const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
        if (!bearer) return reply({ error: "invalid-token" }, 401);
        const token = await verifier.verifyToken(bearer).catch(() => undefined);
        const identity = token && (await verifier.authenticate(bearer).catch(() => undefined));
        if (!token || !identity || identity.callerKind === "service")
          return reply({ error: "invalid-token" }, 401);
        const principal = await authorize(identity);
        if (!principal) return reply({ error: "authorization_refused" }, 403);
        const stillAuthorized = async () => (await authorize(identity)) === principal;

        let input: GameAction | undefined;
        let observation: unknown;
        const actionId = operation === "act" ? url.searchParams.get("actionId") : null;
        if (actionId !== null && !ACTION_ID.test(actionId))
          return reply({ error: "invalid-action-id" }, 400);
        const text = operation === "act" ? await readBody(request).catch(() => null) : null;
        if (text === undefined) return reply({ error: "request-too-large" }, 413);
        // The private-game door's screen: nothing a visitor sent reaches the board or a turn.
        const sensitive = await screenSensitiveText(
          sentTexts(request, text, url.searchParams),
          authoredValues,
        );
        if (sensitive) return reply(sensitiveTextRefusal(sensitive), SENSITIVE_TEXT_STATUS);
        if (operation === "act") {
          try {
            const value = text ? JSON.parse(text) : undefined;
            if (["inventory", "status", "examine"].includes(value?.kind)) observation = value;
            else input = action(value);
          } catch {
            return reply({ error: "invalid-body" }, 400);
          }
          if (!input && !observation) return reply({ error: "invalid-action" }, 400);
        } else if (operation === "perceptions" && !feedQuery(url.searchParams))
          return reply({ error: "invalid-query" }, 400);

        const turn = async (): Promise<Response> => {
          const loaded = load(start);
          if (!loaded || (!start && loaded.gameId !== route?.[1]))
            return reply({ error: "unknown-game" }, 404);
          const { gameId, records, members, saved } = loaded;
          // An authorized access keeps the board alive, as a turn does.
          if (saved && !touch(gameId)) return reply({ error: "unknown-game" }, 404);
          const board = boards(gameId, records, members);
          // Coming to the board makes the visitor a member, whose feed starts here.
          const visitor = board.visitor(principal);
          if (saved) enrol(gameId, board.members());
          // Members see what a private game's player sees: no space IDs or exit destinations.
          const shown = (answer: GameAnswer) => {
            const view = playerAnswer(answer, narrator);
            return {
              ...view,
              look: view.look.ok ? { ...view.look, selfId: view.guestId } : view.look,
              mode: "shared",
            };
          };
          switch (operation) {
            case "start": {
              if (!saved && save(gameId, [], undefined) !== "saved")
                return reply({ error: "board-changed" }, 409);
              if (!saved) enrol(gameId, board.members());
              const answer = shown(visitor.read());
              return reply({
                answer,
                ...firstMoves(answer),
                identity: { issuer: token.issuer, subject: token.subject },
              });
            }
            case "answer":
              return reply(shown(visitor.read()));
            case "perceptions": {
              const query = feedQuery(url.searchParams)!;
              return reply({ perceptions: visitor.perceptions(query.after) });
            }
            case "why": {
              const index = url.searchParams.get("decisions");
              if (url.searchParams.size !== 1 || !index || !/^[1-9]\d*$/u.test(index))
                return reply({ error: "invalid-query" }, 400);
              const explanations = visitor.explanations(Number(index));
              return explanations
                ? reply({ explanations })
                : reply({ error: "unknown-event" }, 404);
            }
          }
          // A used action ID is refused before any billable choice.
          if (actionId && used(gameId, actionId)) return reply({ error: "duplicate-action" }, 409);
          if (observation) {
            const current = shown(visitor.read());
            if (
              !firstMoves(current).suggestions.some((move) => isDeepStrictEqual(move, observation))
            )
              return reply({ error: "invalid-action" }, 400);
            if (actionId && claim(gameId, actionId) === "duplicate")
              return reply({ error: "duplicate-action" }, 409);
            return reply(current);
          }
          const answer = choose
            ? await visitor.actLive(input!, choose(principal))
            : visitor.act(input!);
          if (choose && !(await stillAuthorized()))
            return reply({ error: "authorization_refused" }, 403);
          const changed = board.journalSize() !== records.length;
          // A refused turn leaves the journal as it was but still uses its action ID.
          const outcome =
            changed || actionId ? save(gameId, board.journal(), saved, actionId) : "saved";
          if (outcome === "duplicate") return reply({ error: "duplicate-action" }, 409);
          if (outcome === "changed") {
            // The lost turn still uses its action ID, so a reuse is refused as a duplicate.
            if (actionId && claim(gameId, actionId) === "duplicate")
              return reply({ error: "duplicate-action" }, 409);
            // The player's own game may have expired and been replaced meanwhile: never
            // project another game's records or members under this game's ID.
            const current = load(false);
            if (current?.gameId !== gameId) return reply({ error: "unknown-game" }, 404);
            return reply(
              shown({
                ...boards(gameId, current.records, current.members).visitor(principal).read(),
                refusal: {
                  code: "board-changed",
                  reason: "Someone else moved first. Look again and retry.",
                },
              }),
            );
          }
          if (changed) notify();
          // Members may have come while the character chose: list the people as the board
          // stands now, keeping this turn's speech and explanations.
          const after = load(false);
          if (after?.gameId !== gameId) return reply({ error: "unknown-game" }, 404);
          const { people } = boards(gameId, after.records, after.members).visitor(principal).read();
          return reply(shown({ ...answer, people }));
        };

        if (operation === "perceptions") {
          const query = feedQuery(url.searchParams)!;
          const seen = revision;
          const first = await turn();
          const { perceptions } = (await first.clone().json()) as { perceptions?: unknown[] };
          const left = deadline - now();
          if (!first.ok || perceptions?.length || query.waitMs === 0 || left <= 0 || closing)
            return first;
          // A turn stored while this read was in flight is read at once, not waited for.
          if (revision === seen) await nextTurn(left);
          if (closing) return first;
          // A new read checks the credential and membership again and waits on to the deadline.
          return serve(new Request(url, request), deadline);
        }
        const previous = active;
        const next = Promise.withResolvers<void>();
        active = next.promise;
        try {
          await previous;
          if (!(await stillAuthorized())) return reply({ error: "authorization_refused" }, 403);
          return await turn();
        } finally {
          next.resolve();
        }
      }
      return handle;
    },
  };
}
