import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { VerifiedExternalIdentity } from "@clockgrove/application";
import type { Narrator } from "@clockgrove/contracts";
import {
  type CaveChooser,
  type CaveRecord,
  createPrivateGameWorld,
  type GameAction,
  type PrivateGameDefinition,
} from "@clockgrove/simulator";
import { action, feedQuery } from "../src/private-games.js";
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
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "caves.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS caves (
    board TEXT PRIMARY KEY, game TEXT NOT NULL, guest TEXT, journal TEXT NOT NULL, expires INTEGER NOT NULL
  )`);
  // Turns on the board run one at a time; feed readers wait for the next stored turn.
  let active: Promise<void> = Promise.resolve();
  const waiters = new Set<() => void>();
  let closing = false;
  function notify() {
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
    return { gameId, records, saved: saved ? String(saved.journal) : undefined };
  }

  function save(gameId: string, journal: readonly CaveRecord[], prior: string | undefined) {
    // Never hold a SQLite write lock over a model call. Another host may have advanced or
    // expired the board while a character chose.
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db.prepare("SELECT journal FROM caves WHERE board = 'shared'").get();
      if ((current ? String(current.journal) : undefined) !== prior) {
        db.exec("ROLLBACK");
        return false;
      }
      db.prepare("INSERT OR REPLACE INTO caves VALUES ('shared', ?, NULL, ?, ?)").run(
        gameId,
        JSON.stringify(journal),
        now() + LIFETIME,
      );
      db.exec("COMMIT");
      return true;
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
      async function handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const path = url.pathname;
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
        if (operation === "act") {
          const text = await readBody(request).catch(() => null);
          if (text === undefined) return reply({ error: "request-too-large" }, 413);
          try {
            input = text ? action(JSON.parse(text)) : undefined;
          } catch {
            return reply({ error: "invalid-body" }, 400);
          }
          if (!input) return reply({ error: "invalid-action" }, 400);
        } else if (operation === "perceptions" && !feedQuery(url.searchParams))
          return reply({ error: "invalid-query" }, 400);

        const turn = async (): Promise<Response> => {
          const loaded = load(start);
          if (!loaded || (!start && loaded.gameId !== route?.[1]))
            return reply({ error: "unknown-game" }, 404);
          const { gameId, records, saved } = loaded;
          const board = boards(gameId, records);
          const visitor = board.visitor(principal);
          switch (operation) {
            case "start":
              if (!saved && !save(gameId, [], undefined))
                return reply({ error: "board-changed" }, 409);
              return reply({
                answer: { ...visitor.read(), mode: "shared", ...(narrator && { narrator }) },
                identity: { issuer: token.issuer, subject: token.subject },
              });
            case "answer":
              return reply({ ...visitor.read(), mode: "shared", ...(narrator && { narrator }) });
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
          const answer = choose
            ? await visitor.actLive(input!, choose(principal))
            : visitor.act(input!);
          if (choose && !(await stillAuthorized()))
            return reply({ error: "authorization_refused" }, 403);
          const changed = board.journalSize() !== records.length;
          if (changed && !save(gameId, board.journal(), saved))
            return reply({
              ...boards(gameId, load(false)?.records ?? records)
                .visitor(principal)
                .read(),
              mode: "shared",
              refusal: {
                code: "board-changed",
                reason: "Someone else moved first. Look again and retry.",
              },
            });
          if (changed) notify();
          return reply({ ...answer, mode: "shared", ...(narrator && { narrator }) });
        };

        if (operation === "perceptions") {
          const query = feedQuery(url.searchParams)!;
          const first = await turn();
          const { perceptions } = (await first.clone().json()) as { perceptions?: unknown[] };
          if (!first.ok || perceptions?.length || query.waitMs === 0 || closing) return first;
          const deadline = Date.now() + query.waitMs;
          await nextTurn(query.waitMs);
          if (closing) return first;
          // A new read checks the credential and membership again and waits on to the deadline.
          url.searchParams.set("waitMs", String(Math.max(0, deadline - Date.now())));
          return handle(new Request(url, request));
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
