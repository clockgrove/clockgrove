import { type Delivery, deliveryChanges, type Holder, type WorldState } from "@clockgrove/domain";
import { type VisitorMap, visitorHandle, visitorItemById } from "@clockgrove/kernel";

function roleOf(d: Delivery, id: string) {
  if (d.debtor.kind === "persona" && d.debtor.personaId === id) return "debtor";
  if (d.creditor.kind === "persona" && d.creditor.personaId === id) return "creditor";
  return undefined;
}

function handle(map: VisitorMap, id: string) {
  const item = visitorItemById(map, id);
  return item ? visitorHandle(map, item) : id;
}

/** Only agreed operands, never the private movement or witness records. */
export function playerDeliveries(state: WorldState, map: VisitorMap, id: string) {
  const goods = (g: Delivery["give"]) => ("kind" in g ? g : { objectId: handle(map, g.objectId) });
  return (state.deliveries ?? []).flatMap((d) => {
    const role = roleOf(d, id);
    if (!role) return [];
    const other = role === "debtor" ? d.creditor : d.debtor;
    return [
      {
        private: true,
        deliveryId: d.deliveryId,
        role,
        other:
          other.kind === "persona"
            ? other
            : { kind: other.kind, objectId: handle(map, other.objectId) },
        promised: goods(d.give),
        ...(d.inReturn && { inReturn: goods(d.inReturn) }),
        ...(d.storeId && { storeId: handle(map, d.storeId) }),
        deadline: String(d.deadline),
        ...(d.acceptedAt === undefined
          ? { status: "offered", offeredBy: d.offeredBy }
          : {
              status: "accepted",
              remaining: d.remaining,
              ...(role === "debtor" && d.nextAt === d.deadline && { dueSoon: true }),
            }),
      },
    ];
  });
}

/** Reconstruct private notices from the same journal cut as the rest of the scene. */
export function deliveryNotices(
  before: WorldState,
  after: WorldState,
  map: VisitorMap,
  id: string,
  playerName: (personaId: string) => string,
  release: boolean,
  warning?: string,
) {
  const thing = (objectId: string) => visitorItemById(map, objectId)?.name ?? handle(map, objectId);
  const name = (who: Holder) =>
    who.kind === "character"
      ? thing(who.objectId)
      : who.personaId === id
        ? "you"
        : playerName(who.personaId);
  const terms = (d: Delivery) => {
    const goods = "kind" in d.give ? `${d.give.quantity} ${d.give.kind}` : thing(d.give.objectId);
    return `Delivery ${d.deliveryId} of ${goods} from ${name(d.debtor)} to ${name(d.creditor)} by ${d.deadline}`;
  };
  if (warning) {
    const d = before.deliveries?.find((one) => one.deliveryId === warning);
    return d && roleOf(d, id) === "debtor"
      ? [`${terms(d)} is due soon. You still owe ${d.remaining}.`]
      : [];
  }
  return deliveryChanges(before, after, release).flatMap(({ delivery, outcome }) => {
    if (!roleOf(delivery, id) && !delivery.playerWitnesses?.includes(id)) return [];
    const result = outcome === "defaulted" ? "broken" : outcome;
    return [`${terms(delivery)} was ${result} at ${after.simulationTime}.`];
  });
}
