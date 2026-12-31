import type { SimTimeMs } from "@clockgrove/contracts";
import {
  cropSpent,
  distanceFloor,
  entityIsActive,
  isBuiltInKind,
  isTradeAmount,
  isVisitorTradeOffer,
  type PlotDeclaration,
  type PlotUse,
  plotHolder,
  type RoutineAction,
  type TradeOffer,
  timeOfDayAt,
  tradeLimits,
  visitorTradeHolder,
  type WorkInterests,
  type WorkPolicy,
  type WorkResident,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  workResident,
} from "@clockgrove/domain";
import { sha256Hex } from "../../perception/sha256.js";
import { ordinaryRefusal } from "../../world/containment.js";
import { worldContinuousAt } from "../../world/continuous.js";
import { vesselCapacity } from "../../world/resources.js";
import { carriedHolder } from "../../world/things.js";

/** An ordinary actor command a resident's work comes to. */
export interface WorkCommand {
  readonly type:
    | "plot.water"
    | "plot.harvest"
    | "plot.clear"
    | "plot.plant"
    | "resource.transfer"
    | "trade.accept"
    | "trade.decline"
    | "trade.offer"
    | "trade.withdraw"
    | "water.draw";
  readonly payload: Readonly<Record<string, unknown>>;
}

/** One thing a resident could do now: how much it matters, and the command that does it. */
export interface WorkOption {
  readonly action: RoutineAction;
  /** The thing the action is done to; absent for a trade. */
  readonly target: WorldEntity | undefined;
  /** Basis points, weighed as hunger is. */
  readonly need: bigint;
  /** Whether the resident is within `reach` of the target. */
  readonly inPlace: boolean;
  readonly command: WorkCommand;
}

/**
 * How much each task matters, in basis points. Decision: food about to spoil first, then the next
 * crop, then an answer someone waits for, then water, then what can wait for evening.
 */
const NEED = Object.freeze({
  harvest: 9_500n,
  plant: 9_000n,
  clear: 8_500n,
  answer: 8_000n,
  /** A crop at the watering mark; a bone-dry one adds `waterDry`. */
  water: 4_000n,
  waterDry: 3_500n,
  /** A half-empty can; an empty one adds `drawEmpty`. */
  draw: 1_500n,
  drawEmpty: 1_500n,
  store: 1_000n,
  offer: 500n,
});

type Kind = "food" | "water";
/** The sides of an offer of food and water alone, which is all a resident's interests weigh. */
function weighed({ give, want }: TradeOffer) {
  if (!isTradeAmount(give) || !isTradeAmount(want)) return undefined;
  if (!isBuiltInKind(give.kind) || !isBuiltInKind(want.kind)) return undefined;
  return { give: { ...give, kind: give.kind }, want: { ...want, kind: want.kind } };
}
const other = (kind: Kind): Kind => (kind === "food" ? "water" : "food");

/**
 * How long until a resident with nothing to do looks again: the next of the marks `restMs` apart
 * that every resident keeps from the start of work, or the next working day. Idle looks so fall
 * together, one instant of due work for a whole village.
 */
export function workRest(policy: WorldBehaviorPolicy, work: WorkPolicy, time: bigint): bigint {
  const now = timeOfDayAt(policy, time);
  const { startMs, endMs } = work.hours;
  if (now >= startMs) {
    const rest = work.restMs - ((now - startMs) % work.restMs);
    if (now + rest < endMs) return rest;
  }
  return now < startMs ? startMs - now : policy.environment!.dayLengthMs! - now + startMs;
}

/**
 * What a resident could do at `time`, most needed first ([work](../../../../domain/docs/work.md)).
 * Every option is one the world's ordinary rules would allow it where the work is. It reads no
 * random stream and asks no model. `walkable` says whether the actor could walk to where an option is.
 */
export function workOptions(
  state: WorldState,
  actor: WorldEntity,
  position: readonly bigint[],
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
  walkable: (action: RoutineAction, target: WorldEntity) => boolean,
): readonly WorkOption[] {
  const work = policy.utility?.work;
  const resident = workResident(policy, actor.objectId);
  if (work === undefined || resident === undefined) return [];
  const now = timeOfDayAt(policy, time);
  if (now < work.hours.startMs || now >= work.hours.endMs) return [];
  const reach = BigInt(work.reach);
  const byId = new Map<string, WorldEntity>(state.entities.map((item) => [item.objectId, item]));
  const options: WorkOption[] = [];
  /**
   * Adds the option when the ordinary checks would pass for the actor standing at its target, and
   * says whether it did and the actor could get there. One it cannot walk to stays in the list, for
   * the scorer to record as unreachable.
   */
  const add = (
    kind: RoutineAction["kind"],
    target: WorldEntity | undefined,
    need: bigint,
    command: WorkCommand,
    within = reach,
  ): boolean => {
    if (
      target !== undefined &&
      (!entityIsActive(target) ||
        target.spaceId !== actor.spaceId ||
        target.pose.frameId !== actor.pose.frameId ||
        target.pose.frameVersion !== actor.pose.frameVersion)
    )
      return false;
    const inPlace =
      target === undefined || distanceFloor(position, target.pose.coordinates) <= within;
    const { movement: _movement, ...still } = actor;
    const there = {
      ...still,
      pose: {
        ...actor.pose,
        coordinates: inPlace ? position : target.pose.coordinates,
      },
    } as WorldEntity;
    const standing = {
      ...state,
      simulationTime: time,
      entities: state.entities.map((item) => (item.objectId === actor.objectId ? there : item)),
    };
    if (ordinaryRefusal(policy, standing, command.type, command.payload, actor.objectId))
      return false;
    const action: RoutineAction = Object.freeze({
      kind,
      ...(target === undefined ? {} : { targetObjectId: target.objectId }),
    });
    options.push({ action, target, need, inPlace, command });
    return inPlace || walkable(action, target);
  };
  const can = carriedHolder(state, actor.objectId, "water");
  const basket = carriedHolder(state, actor.objectId, "food");
  const quantity = (id: string | undefined) =>
    id === undefined ? 0 : (byId.get(id)?.resource?.quantity ?? 0);
  /** The offers it has open: it makes one at a time, and may make more when asked to in talk. */
  const offered = (state.trades ?? []).filter(
    (offer) => !isVisitorTradeOffer(offer) && offer.actorId === actor.objectId,
  );
  /** What its open offers may yet take from it together, which no other act or trade may spend. */
  const promised = (kind: Kind) =>
    offered.reduce(
      (sum, { give }) => (isTradeAmount(give) && give.kind === kind ? sum + give.quantity : sum),
      0,
    );
  const interests = resident.goods ?? work.goods;
  const held = { food: quantity(basket), water: quantity(can) };
  tendPlots();
  drawWater();
  storeFood();
  if (resident.tasks.includes("trade")) trade(resident);
  return options.sort((left, right) =>
    left.need === right.need ? 0 : left.need > right.need ? -1 : 1,
  );

  function tendPlots(): void {
    for (const plot of policy.plots?.entries ?? []) {
      const holder = plotHolder(policy, state, plot.id);
      const own = holder !== undefined && "actorId" in holder && holder.actorId === actor.objectId;
      const cursor = state.plots?.find((entry) => entry.plotId === plot.id);
      const asked = own
        ? undefined
        : cursor?.grants.find((grant) => grant.actorId === actor.objectId)?.uses;
      // A resident helps on a visitor's plot when its holder asks; its own plot comes first.
      const helping = holder !== undefined && "personaId" in holder && asked !== undefined;
      if (!own && !helping) continue;
      const may = (use: PlotUse) =>
        own
          ? resident!.tasks.includes(use)
          : asked!.includes(use) && resident!.helps?.includes(use) === true;
      const weigh = (need: bigint) => (own ? need : need / 2n);
      tendPlot(plot, own, cursor?.fallow === true, cursor?.seeds ?? 0, may, weigh);
    }
  }
  function tendPlot(
    plot: PlotDeclaration,
    own: boolean,
    fallow: boolean,
    seeds: number,
    may: (use: PlotUse) => boolean,
    weigh: (need: bigint) => bigint,
  ): void {
    const plant = byId.get(plot.plantId);
    if (plant === undefined) return;
    const base = { schemaVersion: 1, plotId: plot.id, actorId: actor.objectId };
    if (fallow) {
      if (may("plant") && seeds > 0)
        add("plant-plot", plant, weigh(NEED.plant), { type: "plot.plant", payload: base });
      return;
    }
    const food = quantity(plot.plantId);
    if (food > 0) {
      const toObjectId = own ? basket : plot.foodObjectId;
      if (may("harvest") && toObjectId !== undefined)
        add("harvest-plot", plant, weigh(NEED.harvest), {
          type: "plot.harvest",
          payload: { ...base, toObjectId, quantity: food },
        });
      return;
    }
    if (cropSpent(policy, state, plot.plantId)) {
      if (may("clear") && seeds > 0)
        add("clear-plot", plant, weigh(NEED.clear), { type: "plot.clear", payload: base });
      return;
    }
    const { below, to, unlessRain } = work!.watering;
    const fromObjectId = own ? can : plot.waterObjectId;
    // Its own can holds back what its open offer may take and the reserve it would leave.
    const kept = own && promised("water") > 0 ? promised("water") + interests.keeps.water : 0;
    const usable = quantity(fromObjectId) - kept;
    if (!may("water") || usable <= 0 || state.weather.rainIntensity >= unlessRain) return;
    const settled =
      worldContinuousAt(state, policy, time, new Set([plot.plantId])).plants.find(
        (entry) => entry.objectId === plot.plantId,
      ) ?? state.ecology?.plants.find((entry) => entry.objectId === plot.plantId);
    if (settled === undefined || settled.wetness >= below) return;
    const wanted = Math.ceil((to - settled.wetness) / policy.plots!.wetnessPerWaterUnit);
    const dry = (NEED.waterDry * BigInt(below - settled.wetness)) / BigInt(below);
    add("water-plot", plant, weigh(NEED.water + dry), {
      type: "plot.water",
      payload: { ...base, fromObjectId, quantity: Math.min(usable, Math.max(1, wanted)) },
    });
  }
  /**
   * Fills its can at the nearest well or barrel it may draw from and can get to, when it is half empty
   * or more, or when an offer it would take waits for the water to pay it.
   */
  function drawWater(): void {
    const water = policy.plots?.water;
    if (!resident!.tasks.includes("draw") || water === undefined || can === undefined) return;
    if (!water.vessels.some((vessel) => vessel.objectId === can)) return;
    const capacity = vesselCapacity(policy, can);
    if (held.water * 2 > capacity && !offersTo(resident!).some(({ answer }) => answer === "wait"))
      return;
    const sources = water.sources
      .flatMap((id) => {
        const entity = byId.get(id);
        return entity === undefined ||
          !entityIsActive(entity) ||
          (entity.resource?.quantity ?? 0) === 0 ||
          entity.spaceId !== actor.spaceId ||
          entity.pose.coordinates.length !== position.length
          ? []
          : [{ entity, away: distanceFloor(position, entity.pose.coordinates) }];
      })
      .sort((left, right) =>
        left.away !== right.away
          ? left.away < right.away
            ? -1
            : 1
          : left.entity.objectId < right.entity.objectId
            ? -1
            : 1,
      );
    const empty = (NEED.drawEmpty * BigInt(capacity - held.water)) / BigInt(capacity);
    const within = reach < BigInt(water.reach) ? reach : BigInt(water.reach);
    for (const { entity: source } of sources) {
      const payload = {
        schemaVersion: 1,
        actorId: actor.objectId,
        sourceObjectId: source.objectId,
        vesselObjectId: can,
      };
      const command = { type: "water.draw", payload } as const;
      if (add("draw-water", source, NEED.draw + empty, command, within)) return;
    }
  }
  /** Carries the food above what it keeps to its store, once the day's market is over. */
  function storeFood(): void {
    const store = resident!.storeObjectId;
    const spare = held.food - interests.keeps.food - promised("food");
    if (store === undefined || basket === undefined || spare <= 0) return;
    if (work!.market !== undefined && now < work!.market.endMs) return;
    add("store-food", byId.get(store), NEED.store, {
      type: "resource.transfer",
      payload: {
        schemaVersion: 1,
        fromObjectId: basket,
        toObjectId: store,
        kind: "food",
        quantity: spare,
      },
    });
  }
  /** Answers the first offer made to it, else takes back an offer it cannot keep, else makes one. */
  function trade(self: WorkResident): void {
    const mine = { food: basket, water: can };
    const base = { schemaVersion: 1, actorId: actor.objectId };
    const say = (need: bigint, type: WorkCommand["type"], payload: object) =>
      add("trade", undefined, need, { type, payload: { ...base, ...payload } });
    for (const { offer, answer } of offersTo(self)) {
      if (answer === "wait") continue;
      const before = options.length;
      const sides = weighed(offer);
      if (answer === "accept" && sides !== undefined)
        say(NEED.answer, "trade.accept", {
          tradeId: offer.tradeId,
          receiveObjectId: mine[sides.give.kind],
        });
      // Goods that moved since the offer was made cannot settle it, so it is turned down.
      if (options.length === before) say(NEED.answer, "trade.decline", { tradeId: offer.tradeId });
      return;
    }
    for (const offer of offered) {
      const sides = weighed(offer);
      // Its interests say nothing of any other thing: it stands by such an offer, made when asked to.
      if (sides === undefined) continue;
      const { give, want } = sides;
      const told = "toActorId" in offer;
      const wanting = held[want.kind] < interests.keeps[want.kind];
      // One it made of its own accord comes out of what it does not keep, wherever its goods went since.
      const spare = held[give.kind] - (told ? 0 : interests.keeps[give.kind]);
      const keeping =
        told ||
        byId.get(want.objectId)?.heldBy !== undefined ||
        goodsHere(offer.toPersonaId, want.kind)?.objectId === want.objectId;
      if (spare < promised(give.kind) || !wanting || !keeping) {
        say(NEED.answer, "trade.withdraw", { tradeId: offer.tradeId });
        return;
      }
    }
    if (offered.length > 0) return;
    const { market } = work!;
    if (market === undefined || now < market.startMs || now >= market.endMs) return;
    if ((state.trades?.length ?? 0) >= tradeLimits(policy).open) return;
    for (const want of ["food", "water"] as const) {
      const give = other(want);
      if (held[want] >= interests.keeps[want]) continue;
      // An even swap by its own worth: one of the dearer good for as much of the other as it buys.
      const dearer = interests.worth[want] >= interests.worth[give];
      const ratio = Math.floor(
        dearer
          ? interests.worth[want] / interests.worth[give]
          : interests.worth[give] / interests.worth[want],
      );
      const [wanted, given] = dearer ? [1, ratio] : [ratio, 1];
      if (held[give] - interests.keeps[give] < given) continue;
      const giveObjectId = mine[give];
      const receiveObjectId = mine[want];
      if (giveObjectId === undefined || receiveObjectId === undefined) continue;
      for (const { holderPersonaId } of state.plots ?? []) {
        // One grower's offer at a time to each visitor, so no one is pestered.
        if (
          holderPersonaId === undefined ||
          state.trades?.some(
            (offer) =>
              !isVisitorTradeOffer(offer) &&
              "toPersonaId" in offer &&
              offer.toPersonaId === holderPersonaId,
          )
        )
          continue;
        const theirs = goodsHere(holderPersonaId, want);
        if (theirs === undefined || quantity(theirs.objectId) < wanted) continue;
        const before = options.length;
        say(NEED.offer, "trade.offer", {
          // The visitor reads this id: it is short whatever the resident's id, and does not hold it.
          tradeId: `resident-offer-${sha256Hex(new TextEncoder().encode(`${actor.objectId}\n${time}`)).slice(0, 32)}`,
          give: { objectId: giveObjectId, kind: give, quantity: given },
          receiveObjectId,
          toPersonaId: holderPersonaId,
          want: { objectId: theirs.objectId, kind: want, quantity: wanted },
        });
        if (options.length > before) return;
      }
    }
  }
  /** A visitor's can or basket, where the resident is: from anywhere else no trade would settle. */
  function goodsHere(personaId: string, kind: Kind) {
    const holder = visitorTradeHolder(policy, state, personaId, kind);
    return holder?.spaceId === actor.spaceId ? holder : undefined;
  }
  /** The open offers made to it, in order, each with its answer; none when it does not trade. */
  function offersTo(self: WorkResident) {
    if (!self.tasks.includes("trade")) return [];
    return (state.trades ?? []).flatMap((offer) =>
      "toActorId" in offer && offer.toActorId === actor.objectId
        ? [{ offer, answer: answerTo(offer, self, interests) }]
        : [],
    );
  }
  /**
   * Its answer to an offer, by its own interests: yes when what it gets is worth at least what it
   * pays and it can pay from what it neither keeps nor has promised in its own open offers. A good it
   * is short of is worth double. When only
   * the water is lacking, it waits for its next draw, until the day's end.
   */
  function answerTo(
    offer: TradeOffer,
    self: WorkResident,
    { worth, keeps }: WorkInterests,
  ): "accept" | "decline" | "wait" {
    const sides = weighed(offer);
    // Its interests are in food and water alone, and it parts with nothing else unasked.
    if (sides === undefined) return "decline";
    const { give: gets, want: pays } = sides;
    const capacity =
      can !== undefined && policy.plots?.water?.vessels.some((vessel) => vessel.objectId === can)
        ? vesselCapacity(policy, can)
        : undefined;
    const short = held[gets.kind] < keeps[gets.kind];
    const value = gets.quantity * worth[gets.kind] * (short ? 2 : 1);
    if (value < pays.quantity * worth[pays.kind]) return "decline";
    if (gets.kind === pays.kind) return "decline";
    // Water that would not fit the can is no use to it.
    if (gets.kind === "water" && capacity !== undefined && held.water + gets.quantity > capacity)
      return "decline";
    const kept = keeps[pays.kind] + promised(pays.kind);
    if (held[pays.kind] - kept >= pays.quantity) return "accept";
    return pays.kind === "water" &&
      self.tasks.includes("draw") &&
      capacity !== undefined &&
      capacity - kept >= pays.quantity &&
      now + work!.restMs < work!.hours.endMs
      ? "wait"
      : "decline";
  }
}
