import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunView } from "@clockgrove/contracts";
import { type GameAnswer, type GameEvent, SCENARIO_LIMITS } from "@clockgrove/simulator";

import { type CostRow, costTotals } from "../src/cost-totals.js";
import { type callRecord, completion } from "./private-game-calls.js";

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

function status({ outcome, turn }: GameAnswer) {
  if (outcome === "won") return "won";
  return turn >= SCENARIO_LIMITS.steps ? "ended" : "playing";
}

interface RecordState {
  assists: boolean;
  journal: GameEvent[];
  refusal: NonNullable<GameAnswer["refusal"]> | null;
  refusals: NonNullable<GameAnswer["refusal"]>[];
}

export function openGameStore(directory: string, now: () => number) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "games.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS issuer (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS read_audit (
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      viewer TEXT NOT NULL, game_id TEXT, operation TEXT NOT NULL, decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL,
      lifetime_ms INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL, turn INTEGER NOT NULL, status TEXT NOT NULL
    ) STRICT;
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
    CREATE INDEX IF NOT EXISTS games_owner ON games(owner);
  `);
  db.prepare("INSERT OR IGNORE INTO issuer VALUES (1, ?)").run(
    randomBytes(32).toString("base64url"),
  );
  const key = db.prepare("SELECT key FROM issuer WHERE id = 1").get()?.key;
  if (typeof key !== "string") throw new Error("Missing guest issuer key");
  const inspectGame = db.prepare("SELECT state FROM games WHERE id = ?");
  const plays = db.prepare("SELECT 1 FROM games WHERE owner = ? LIMIT 1");
  const audit = db.prepare(
    "INSERT INTO read_audit(viewer,game_id,operation,decision) VALUES(?,?,?,?)",
  );
  const retire = db.prepare("DELETE FROM games WHERE expires_at <= ?");
  // Serialize retirement with both refresh and the capacity check across server processes.
  function access<T>(run: (time: number) => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      retire.run(time);
      const result = run(time);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const load = db.prepare(`
    UPDATE games SET expires_at = max(expires_at, ? + lifetime_ms)
    WHERE id = ? AND owner = ? RETURNING state
  `);
  const insert = db.prepare(`
    INSERT INTO games (id, owner, state, lifetime_ms, expires_at, started_at, turn, status)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM games) < ?
  `);
  const summaries = db.prepare(`
    SELECT id, owner, started_at, expires_at - lifetime_ms AS active_at, turn, status
    FROM games WHERE (? IS NULL OR (expires_at - lifetime_ms, id) < (?, ?))
    ORDER BY active_at DESC, id DESC LIMIT ?
  `);
  const append = db.prepare(`
    INSERT INTO game_calls (game_id, sequence, record, action_id)
    SELECT ?, coalesce(max(sequence), 0) + 1, ?, ? FROM game_calls WHERE game_id = ?
    RETURNING sequence
  `);
  const actionSequence = db.prepare(
    "SELECT sequence FROM game_calls WHERE game_id = ? AND action_id = ?",
  );
  function log(id: string, call: Call, response?: Response, actionId: string | null = null) {
    const sequence = append.get(id, JSON.stringify(call), actionId, id)?.sequence;
    if (typeof sequence !== "number") throw new Error("Missing call sequence");
    response ??= Response.json({ sequence }, { headers: { "cache-control": "no-store" } });
    response.headers.set("Clockgrove-Call-Sequence", String(sequence));
    return response;
  }
  const change = db.prepare(
    "UPDATE games SET state = ?, turn = ?, status = ? WHERE id = ? AND owner = ? AND state = ?",
  );
  const owns = db.prepare("SELECT 1 FROM games WHERE id = ? AND owner = ?");
  const finish = db.prepare(
    "UPDATE game_calls SET completion = ?, completed_at = ? WHERE game_id = ? AND sequence = ? AND completion IS NULL",
  );
  const exists = db.prepare("SELECT 1 FROM game_calls WHERE game_id = ? AND sequence = ?");
  const prompt = db.prepare(
    "SELECT record, completion, completed_at, owner FROM game_calls JOIN games ON games.id = game_id WHERE game_id = ? AND sequence = ?",
  );
  const inspect = db.prepare(
    "SELECT sequence, record, completion FROM game_calls WHERE game_id = ? AND sequence > ? ORDER BY sequence LIMIT ?",
  );
  const completions = db.prepare(
    "SELECT completed_at, completion FROM game_calls WHERE completed_at >= ? AND completed_at < ?",
  );
  const gameCompletions = db.prepare(
    "SELECT completed_at, completion FROM game_calls WHERE game_id = ? AND completed_at IS NOT NULL",
  );

  type Window = { fromMs: number; toMs: number; groupBy: "world" | "day" };
  function* costRows(target: string | Window): Generator<CostRow> {
    const records =
      typeof target === "string"
        ? gameCompletions.iterate(target)
        : completions.iterate(target.fromMs, target.toMs);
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

  const callAudit = db.prepare("INSERT INTO game_call_audit VALUES (?, ?, ?, ?, ?, ?)");
  return {
    key,
    close: () => db.close(),
    plays: (viewer: string) => access(() => !!plays.get(viewer)),
    audit(viewer: string, gameId: string | null, operation: string, decision: "allow" | "deny") {
      audit.run(viewer, gameId, operation, decision);
    },
    create(
      answer: GameAnswer,
      owner: string,
      journal: GameEvent[],
      guest: boolean,
      call: Call,
      response: Response,
    ) {
      const id = answer.gameId;
      const lifetime = (guest ? 14 : 365) * DAY_MS;
      const state = JSON.stringify({ journal, refusal: null, refusals: [], assists: false });
      return access((time) => {
        if (
          !insert.run(
            id,
            owner,
            state,
            lifetime,
            time + lifetime,
            time,
            answer.turn,
            status(answer),
            MAX_GAMES,
          ).changes
        )
          return;
        return log(id, call, response);
      });
    },
    inspectJournal(id: string) {
      const prior = access(() => inspectGame.get(id)?.state);
      if (typeof prior !== "string") return undefined;
      const state: RecordState = JSON.parse(prior);
      return state.journal;
    },
    play(
      id: string,
      owner: string,
      inspector: boolean,
      actionId: string | null,
      run: (saved: RecordState) => {
        response?: Response;
        call: Call;
        next?: { answer: GameAnswer; journal: GameEvent[]; assists?: boolean };
      },
    ): Response | undefined {
      return access((time) => {
        const player = load.get(time, id, owner);
        const prior = (player ?? (inspector ? inspectGame.get(id) : undefined))?.state;
        if (typeof prior !== "string") return;
        if (actionId && actionSequence.get(id, actionId))
          return Response.json(
            { error: "duplicate-action" },
            { status: 409, headers: { "cache-control": "no-store" } },
          );
        const state: RecordState = JSON.parse(prior);
        // Games saved before refusal history tracked only the latest refusal.
        state.refusals ??= state.refusal ? [state.refusal] : [];
        const { response, call, next } = run(state);
        if (!player) return response;
        if (next) {
          const { answer, journal } = next;
          const assists = next.assists ?? state.assists;
          const refusal = next.assists === undefined ? (answer.refusal ?? null) : state.refusal;
          const refusals = answer.refusal ? [...state.refusals, answer.refusal] : state.refusals;
          const updated = JSON.stringify({ journal, refusal, refusals, assists });
          if (change.run(updated, answer.turn, status(answer), id, owner, prior).changes !== 1)
            return Response.json(
              { error: "game-changed" },
              { status: 409, headers: { "cache-control": "no-store" } },
            );
        }
        return log(id, call, response, actionId);
      });
    },
    complete(
      id: string,
      owner: string,
      target: string | number,
      value: ReturnType<typeof completion>,
    ) {
      return access((time) => {
        if (!owns.get(id, owner)) return "unknown-game";
        if (!value) return "invalid-completion";
        const sequence =
          typeof target === "number" ? target : actionSequence.get(id, target)?.sequence;
        if (typeof sequence !== "number") return "unknown-call";
        if (finish.run(JSON.stringify(value), time, id, sequence).changes) return sequence;
        return exists.get(id, sequence) ? "call-completed" : "unknown-call";
      });
    },
    list(viewer: string, limit: number, cursor?: { time: number; id: string }) {
      return access(() => {
        audit.run(viewer, null, "list", "allow");
        const time = cursor?.time ?? null;
        const rows = summaries.all(time, time, cursor?.id ?? null, limit + 1);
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
            playerPseudonym: createHmac("sha256", Buffer.from(key, "base64url"))
              .update(`private-game-player:${String(row.owner)}`)
              .digest("hex"),
            cost: { knownCostMicrousd, unknownCalls },
          };
        });
        const last = games.at(-1);
        const nextCursor =
          rows.length > limit && last ? `${last.lastActiveAtMs}.${last.gameId}` : null;
        return { games, nextCursor };
      });
    },
    costs(target: string | Window, viewer: string) {
      return access(() => {
        const id = typeof target === "string" ? target : null;
        const found = id === null || !!inspectGame.get(id);
        audit.run(viewer, id, "costs", found ? "allow" : "deny");
        if (!found) return;
        return costTotals(costRows(target), typeof target === "string" ? "world" : target.groupBy);
      });
    },
    denyInspection(id: string, viewer: string, operation: "calls" | "copy" | "costs") {
      access(() => audit.run(viewer, id, operation, "deny"));
    },
    prompt(
      entry: { gameId: string; callId: string },
      viewer: string,
      ceiling: { conversation: boolean; privateCognition: boolean } | undefined,
    ) {
      return access(() => {
        const { gameId, callId } = entry;
        const [sequence, ordinal] = callId.split(".").map(Number);
        const row = ceiling && prompt.get(gameId, sequence!);
        const model = row?.completion
          ? completion(JSON.parse(String(row.completion)))?.modelCalls[ordinal! - 1]
          : undefined;
        if (!row || !model?.input || !ceiling) {
          audit.run(viewer, gameId, `prompt:${callId}`, "deny");
          return;
        }
        const { privacyClass, text } = model.input;
        const withheldReason = !ceiling.conversation
          ? "conversation"
          : privacyClass === "private_cognition" && !ceiling.privateCognition
            ? "private_cognition"
            : null;
        audit.run(viewer, gameId, `prompt:${callId}`, withheldReason ? "withheld" : "allow");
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
        if (!db.prepare("SELECT 1 FROM games WHERE id = ?").get(id)) return;
        const calls = inspect.all(id, after, limit).map((row) => {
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
        callAudit.run(id, principal, time, after, limit, Number(conversation));
        return calls;
      });
    },
  };
}
