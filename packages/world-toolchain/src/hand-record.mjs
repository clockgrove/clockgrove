import { chmodSync, writeFileSync } from "node:fs";
import { standing } from "./living-score.mjs";

const SECRETS = new Set(["token", "invitation", "pass", "ticket"]);

/** A copy that still shows a secret was there, without its value.
 * @param {any} value @returns {any} */
function safe(value) {
  if (Array.isArray(value)) return value.map(safe);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRETS.has(key) && typeof item === "string" ? "hidden" : safe(item),
    ]),
  );
}

/** The JSON-RPC message in a plain or an event-stream body.
 * @param {string} body @returns {any} */
function message(body) {
  const data = /^data: ?(.+)$/mu.exec(body);
  try {
    return JSON.parse(data?.[1] ?? body);
  } catch {
    return undefined;
  }
}

/**
 * Keeps what guests play by hand in the record `world playtest save` reads. Players are
 * numbered in the order they arrive, and each call names the world its player was in.
 * @param {string} file @param {{id: string, version: string}} pack
 * @returns {(exchange: {request: string, answer: string}) => void}
 */
export function handRecord(file, pack) {
  /** @type {any[]} */
  const calls = [];
  /** @type {Map<string, {player: number, worldId?: string}>} */
  const players = new Map();
  const write = () => {
    const won = standing(calls).win !== undefined;
    writeFileSync(file, `${JSON.stringify({ pack, won, calls }, null, 2)}\n`, { mode: 0o600 });
  };
  // A file already there would keep its own mode. Fail before play when it can't be written.
  write();
  chmodSync(file, 0o600);
  return (exchange) => {
    const { method, params } = message(exchange.request) ?? {};
    const name = params?.name;
    if (method !== "tools/call" || !/^play_/u.test(name)) return;
    const result = message(exchange.answer)?.result;
    const text = result?.content?.find((/** @type {any} */ item) => item.type === "text")?.text;
    const answer = text === undefined ? undefined : message(text);
    if (!answer || typeof answer !== "object") return;
    const input = params.arguments ?? {};
    const entering = name === "play_start" || name === "play_join";
    const token = entering ? (answer.token ?? input.token) : input.token;
    if (typeof token !== "string") return;
    let seat = players.get(token);
    if (!seat) {
      if (!entering || result.isError) return;
      seat = { player: players.size + 1 };
      players.set(token, seat);
    }
    if (entering && answer.world?.worldId) seat.worldId = answer.world.worldId;
    calls.push({
      name,
      input: safe(input),
      answer: safe(answer),
      ...(result.isError && { error: true }),
      ...seat,
    });
    write();
  };
}
