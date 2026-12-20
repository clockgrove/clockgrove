import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { VerifiedExternalIdentity } from "@clockgrove/application";
import { decodeOpaqueId, type Narrator } from "@clockgrove/contracts";
import {
  type CaveChooser,
  type CaveRecord,
  createPrivateGameWorld,
  type PrivateGameDefinition,
} from "@clockgrove/simulator";
import {
  composeIssuerPorts,
  type IdentityLinkResolver,
  type TrustedIssuerSetting,
  TrustedIssuers,
} from "../src/trusted-issuers.js";

// Match private-game-store.ts guest capacity and elapsed inactivity windows.
const MAX_GAMES = 1024;
const DAY = 24 * 60 * 60 * 1000;

async function readCommand(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return;
  const buffer = new Uint8Array(8 * 1024); // private-games.ts MAX_BODY
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > buffer.length) {
      await reader.cancel();
      return;
    }
    buffer.set(value, size);
    size += value.length;
  }
  const body = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)),
  );
  if (typeof body?.command === "string" && Object.keys(body).length === 1)
    return String(body.command);
  return undefined;
}

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

export function openCaveGames(options: {
  mode: "private" | "shared";
  directory: string;
  definition: PrivateGameDefinition & { readonly policy: { readonly narrator?: Narrator } };
  now: () => number;
  issuers: readonly TrustedIssuerSetting[];
  keys: Readonly<Record<string, string>>;
}) {
  const { mode, directory, definition, now } = options;
  const shared = mode === "shared";
  const lifetime = (shared ? 365 : 14) * DAY;
  const issuer = { issue: () => ({ gameId: randomUUID(), guestId: randomUUID() }) };
  const cave = createPrivateGameWorld(definition, issuer).cave(issuer);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "caves.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS caves (
    board TEXT PRIMARY KEY, game TEXT NOT NULL, guest TEXT, journal TEXT NOT NULL, expires INTEGER NOT NULL
  )`);

  const active = new Map<string, Promise<void>>();

  async function play(
    board: string,
    principal: string | undefined,
    token: string | undefined,
    start: boolean,
    command: string | undefined,
    requestedTurn: string | null,
    choose: ((actor: string) => CaveChooser) | undefined,
    stillAuthorized: (() => Promise<boolean>) | undefined,
  ) {
    const time = now();
    db.prepare("DELETE FROM caves WHERE expires <= ?").run(time);
    const saved = db.prepare("SELECT game, guest, journal FROM caves WHERE board = ?").get(board);
    if (!saved && !start) return reply({ error: "unknown-game" }, 404);
    const records: CaveRecord[] = saved ? JSON.parse(String(saved.journal)) : [];
    const gameId = saved ? String(saved.game) : randomUUID();
    const game = principal
      ? cave.shared(gameId, records)
      : saved
        ? cave.resume({ gameId, guestId: String(saved.guest) }, records)
        : cave.start();
    const visitor = "visitor" in game ? game.visitor(decodeOpaqueId(principal, "SubjectId")) : game;
    const id = "gameId" in game ? game.gameId : gameId;
    const actor = "guestId" in game ? game.guestId : principal!;
    const result =
      command === undefined
        ? undefined
        : choose
          ? await visitor.actLive(command, choose(actor))
          : visitor.act(command);
    if (command !== undefined && choose && stillAuthorized && !(await stillAuthorized()))
      return reply({ error: "authorization_refused" }, 403);
    const changed = game.journalSize() !== records.length;
    const journal = changed ? game.journal() : records;
    const turn =
      requestedTurn === null
        ? journal.findLast((record) => record.actor === actor)?.turn
        : Number(requestedTurn);
    const why = turn && journal[turn - 1]?.actor === actor ? visitor.why(turn) : [];

    // Never hold a SQLite write lock over a model call. Another host may have
    // advanced or expired the same board while we waited.
    db.exec("BEGIN IMMEDIATE");
    try {
      const completed = now();
      const current = db
        .prepare("SELECT game, journal, expires FROM caves WHERE board = ?")
        .get(board);
      if (
        current?.game !== saved?.game ||
        current?.journal !== saved?.journal ||
        (current && Number(current.expires) <= completed)
      ) {
        db.exec("ROLLBACK");
        return reply({ error: "board-changed" }, 409);
      }
      if (
        !saved &&
        !shared &&
        Number(db.prepare("SELECT count(guest) AS total FROM caves").get()?.total) >= MAX_GAMES
      ) {
        db.exec("ROLLBACK");
        return reply({ error: "game-capacity" }, 429);
      }
      if (!saved || changed) {
        db.prepare("INSERT OR REPLACE INTO caves VALUES (?, ?, ?, ?, ?)").run(
          board,
          id,
          shared ? null : actor,
          JSON.stringify(journal),
          completed + lifetime,
        );
      } else {
        db.prepare("UPDATE caves SET expires = ? WHERE board = ?").run(completed + lifetime, board);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return reply({
      gameId: id,
      actor,
      mode,
      view: visitor.view(),
      narrator: definition.policy.narrator,
      result,
      token,
      why,
    });
  }

  return {
    close: () => db.close(),
    bind(
      resolveIdentity: IdentityLinkResolver,
      authorize: (identity: VerifiedExternalIdentity) => Promise<string | undefined>,
      choose?: (actor: string) => CaveChooser,
    ) {
      const verifier = new TrustedIssuers(
        composeIssuerPorts(JSON.stringify(options.issuers), JSON.stringify(options.keys), "local"),
        resolveIdentity,
      );
      return async (request: Request): Promise<Response> => {
        const path = new URL(request.url).pathname;
        const root = "/v1/private-games/cave";
        const start = request.method === "POST" && path === root;
        const act = request.method === "POST" && path === `${root}/act`;
        if (!start && !act && !(request.method === "GET" && path === root))
          return reply({ error: "unknown-route" }, 404);
        const command = act ? await readCommand(request).catch(() => undefined) : undefined;
        if (act && !command) return reply({ error: "invalid-command" }, 400);
        const token = !shared && start ? randomBytes(32).toString("base64url") : undefined;
        const bearer =
          token ?? /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
        if (!bearer) return reply({ error: "invalid-token" }, 401);
        let principal: string | undefined;
        let stillAuthorized: (() => Promise<boolean>) | undefined;
        if (shared) {
          const identity = await verifier.authenticate(bearer).catch(() => undefined);
          if (!identity || identity.callerKind === "service")
            return reply({ error: "invalid-token" }, 401);
          principal = await authorize(identity);
          if (!principal) return reply({ error: "authorization_refused" }, 403);
          stillAuthorized = async () => (await authorize(identity)) === principal;
        }
        const board = shared ? "shared" : createHash("sha256").update(bearer).digest("hex");
        const requestedTurn =
          request.method === "GET" ? new URL(request.url).searchParams.get("why") : null;
        const previous = active.get(board);
        const next = Promise.withResolvers<void>();
        active.set(board, next.promise);
        try {
          if (previous) {
            await previous;
            if (stillAuthorized && !(await stillAuthorized()))
              return reply({ error: "authorization_refused" }, 403);
          }
          return await play(
            board,
            principal,
            token,
            start,
            command,
            requestedTurn,
            choose,
            stillAuthorized,
          );
        } finally {
          next.resolve();
          if (active.get(board) === next.promise) active.delete(board);
        }
      };
    },
  };
}
