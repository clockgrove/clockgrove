import { fail } from "../../errors.js";
import { exact, nonNegativeInteger } from "../../validation/shape.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** The visitor actions a round's orders may contain. */
export const ROUND_ORDER_KINDS = [
  "move",
  "pickup",
  "drop",
  "put",
  "use",
  "give",
  "say",
  "whisper",
  "wait",
  "listen",
  "touch",
  "light",
  "extinguish",
] as const;
export type RoundOrderKind = (typeof ROUND_ORDER_KINDS)[number];

// Decision (#1973): 8 visitors giving 16 orders each still fit the game's 256-turn limit twice.
export const ROUND_ORDERS_CEILING = 16;
// Decision (#1973): a play-by-post round left for more than 30 days is abandoned.
export const ROUND_WAIT_CEILING_MINUTES = 30 * 24 * 60;

/** How a private game plays in rounds of secret orders settled together. */
export interface RoundRules {
  /** Who gives orders: every visitor present at the round's opening, or only the leading one. */
  readonly orderers: "everyone" | "leader";
  readonly orders: { readonly maximum: number; readonly kinds: readonly RoundOrderKind[] };
  /** Order kinds in the order a step settles them; seat order breaks ties. */
  readonly sequence: readonly RoundOrderKind[];
  /** The result of orders in one step naming the same thing. */
  readonly conflicts: "none" | "seat" | "lot";
  /** How long a round waits for orders. */
  readonly waitMinutes: number;
  /** What happens to an orderer who committed none when time is up. */
  readonly missing: "hold" | "leave";
}

declare module "../subject.js" {
  interface PrivateGameRules {
    /** Secret orders settled together, round by round; an ordinary game only. */
    readonly rounds?: RoundRules;
  }
}

function choice<T extends string>(
  value: unknown,
  path: string,
  options: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback;
  const found = options.find((option) => option === value);
  if (!found) fail(code, path, `expected one of ${options.join(", ")}`);
  return found;
}

function kinds(value: unknown, path: string): RoundOrderKind[] {
  if (!Array.isArray(value) || !value.length) fail(code, path, "expected a nonempty array");
  const parsed = value.map((kind, i) => choice(kind, `${path}[${i}]`, ROUND_ORDER_KINDS, "wait"));
  if (new Set(parsed).size !== parsed.length) fail(code, path, "duplicate order kind");
  return parsed;
}

function bounded(value: unknown, path: string, limit: number) {
  const n = nonNegativeInteger(value, path, code);
  if (n < 1 || n > limit) fail(code, path, `expected an integer from 1 to ${limit}`);
  return n;
}

export function parseRounds(value: unknown, path: string): RoundRules {
  const raw = exact(
    value,
    ["orders", "waitMinutes"],
    ["orderers", "sequence", "conflicts", "missing"],
    path,
    code,
  );
  const ordersRaw = exact(raw.orders, ["maximum", "kinds"], [], `${path}.orders`, code);
  const orders = {
    maximum: bounded(ordersRaw.maximum, `${path}.orders.maximum`, ROUND_ORDERS_CEILING),
    kinds: kinds(ordersRaw.kinds, `${path}.orders.kinds`),
  };
  let sequence = orders.kinds;
  if (raw.sequence !== undefined) {
    sequence = kinds(raw.sequence, `${path}.sequence`);
    const same =
      sequence.length === orders.kinds.length && sequence.every((k) => orders.kinds.includes(k));
    if (!same) fail(code, `${path}.sequence`, "expected each order kind exactly once");
  }
  return {
    orderers: choice(raw.orderers, `${path}.orderers`, ["everyone", "leader"], "everyone"),
    orders,
    sequence,
    conflicts: choice(raw.conflicts, `${path}.conflicts`, ["none", "seat", "lot"], "none"),
    waitMinutes: bounded(raw.waitMinutes, `${path}.waitMinutes`, ROUND_WAIT_CEILING_MINUTES),
    missing: choice(raw.missing, `${path}.missing`, ["hold", "leave"], "hold"),
  };
}

export const rounds: GameSubject<"rounds"> = { order: 110, parse: parseRounds };
