import { roundRefusal, type SealedOrder, samePerson, sealedOrders } from "@clockgrove/domain";
import { visitorActLength } from "@clockgrove/kernel";
import type { VisitorAct } from "../visitor/act.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { isHarmChoice } from "../visitor/harm-choice.js";
import { isRecord } from "../visitor/reading.js";
import { familiesOf } from "../visitor/registered.js";
import { visitorActKind } from "./play-time.js";

/** The commands whose acts can be ordered. */
const ORDERED: ReadonlySet<string> = new Set([
  "visitor.bar",
  "visitor.brace",
  "visitor.care",
  "visitor.commons",
  "visitor.fasten",
  "visitor.force",
  "visitor.mobility",
  "visitor.move",
  "visitor.say",
  "visitor.sense",
  "visitor.unfasten",
  "visitor.use",
  "visitor.wait",
  "visitor.whisper",
]);

/** The name among `kinds` a phase gives an act, as a game's `turns.acts` names it. */
export function orderKind(
  kinds: readonly string[],
  type: string,
  payload: unknown,
): string | undefined {
  const kind = visitorActKind(type, payload);
  const use = isRecord(payload) ? payload.use : undefined;
  return kinds.find(
    (one) =>
      one === kind ||
      one === use ||
      (kind === "pickup" && one === "take") ||
      (kind === "play-piece" && one === "play"),
  );
}

export const orderAct = ({ type, payload }: SealedOrder) => ({
  type,
  payload: JSON.parse(payload) as Readonly<Record<string, unknown>>,
});

const known = (
  order: ReturnType<typeof orderAct>,
  act: VisitorAct,
  installed: InstalledVisitorPolicy,
) => {
  const { type, payload } = order;
  if (!ORDERED.has(type) || isHarmChoice(order)) return false;
  if (type === "visitor.wait" && Object.keys(payload).length !== 1) return false;
  try {
    return familiesOf(type).some((family) =>
      family.decode({ type, payload, installed, personaId: act.personaId }),
    );
  } catch {
    // An id no thing could have is refused as any other act nobody can do.
    return false;
  }
};

/**
 * What only the command's owner can refuse of orders for a sealed round: one whose time is up though
 * nothing has settled it yet, giving the game up in that moment, which would take back what was
 * given, and acts the phase does not take or that need more time than it has.
 */
export function roundGate(act: VisitorAct, action: unknown, wallTime: (() => bigint) | undefined) {
  if (!isRecord(action)) return undefined;
  const leaves = action.kind === "game-give-up";
  if (!leaves && typeof action.round !== "number") return undefined;
  const open = act.state.games?.open.find(({ gameId }) => gameId === action.gameId);
  const game = act.policy.games?.find(({ id }) => id === open?.game);
  if (!open?.players.some((one) => one.status === "playing" && samePerson(one, act)) || !game)
    return undefined;
  const expired =
    act.locked.clockPolicy?.running !== false &&
    open.turn?.deadline !== undefined &&
    wallTime !== undefined &&
    wallTime() >= BigInt(open.turn.deadline);
  if (leaves)
    return expired && open.turn?.waits && !open.turn.closed
      ? {
          code: "round-closed",
          reason: `Round ${open.turn.round} closed because its time was up, and is being settled. Give the game up once it is.`,
        }
      : undefined;
  const no = roundRefusal(game, open, act, action.round as number, expired);
  if (no) return no;
  const phase = game.turns?.phases.find(({ id }) => id === open.turn?.phase);
  if (action.kind !== "game-orders" || phase?.rule !== "sealed" || !phase.orders) return undefined;
  const { kinds } = phase.orders;
  let length = 0;
  const orders = sealedOrders(action.orders as Parameters<typeof sealedOrders>[0]);
  for (const [index, order] of orders.map(orderAct).entries()) {
    if (!orderKind(kinds, order.type, order.payload) || !known(order, act, act.installed))
      return {
        code: "orders-invalid",
        reason: `Order ${index + 1} is no act this round takes. It takes: ${kinds.join(", ")}.`,
      };
    if (order.type !== "visitor.wait")
      length += visitorActLength(act.policy, visitorActKind(order.type, order.payload));
  }
  return length > phase.lengthMs
    ? { code: "turn-too-short", reason: "Those orders would take longer than the round lasts." }
    : undefined;
}
