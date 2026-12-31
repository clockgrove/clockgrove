import type { SimTimeMs } from "@clockgrove/contracts";
import {
  CONTAINMENT_PAYLOAD_SCHEMAS,
  cropSpent,
  distanceFloor,
  entityIsActive,
  isTradeAmount,
  isVisitorTradeOffer,
  meetsActivityCondition,
  type PlotDeclaration,
  type PlotUse,
  plotHolder,
  type RoutineAction,
  type TradeOffer,
  type TradeSide,
  timeOfDayAt,
  tradeLimits,
  visitorTradeHolder,
  type WorkDefinition,
  type WorkInterests,
  type WorkPolicy,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  workResident,
} from "@clockgrove/domain";
import { sha256Hex } from "../../perception/sha256.js";
import { withAmounts } from "../../visitor/amounts.js";
import { mannerOf } from "../../visitor/characters.js";
import { ordinaryRefusal } from "../../world/containment.js";
import { worldContinuousAt } from "../../world/continuous.js";
import { spendsDelivery } from "../../world/delivery-reserve.js";
import { carriedStore, tradeGoods } from "../../world/held-trades.js";
import { paymentRefusal } from "../../world/payments.js";
import { dealRefused } from "../../world/prices.js";
import { vesselCapacity } from "../../world/resources.js";
import { offersHere, type ShopView } from "./buying.js";
import { supply } from "./cargo.js";

/** An ordinary actor command a resident's work comes to. */
export interface WorkCommand {
  readonly type:
    | "amount.make"
    | "plot.claim"
    | "plot.water"
    | "plot.harvest"
    | "plot.clear"
    | "plot.plant"
    | "resource.transfer"
    | "shop.pay"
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
  readonly command?: WorkCommand;
  readonly destination?: string;
  readonly errand?: WorldEntity["errand"];
}

const inHours = (hours: WorkPolicy["hours"], now: bigint) =>
  !hours || (now >= hours.startMs && now < hours.endMs);

/**
 * How long until a resident with nothing to do looks again: the next of the marks `restMs` apart
 * that every resident keeps from the start of work, or the next working day. Idle looks so fall
 * together, one instant of due work for a whole village.
 */
export function workRest(policy: WorldBehaviorPolicy, work: WorkPolicy, time: bigint): bigint {
  const now = timeOfDayAt(policy, time);
  let delay = work.restMs - (now % work.restMs);
  const day = policy.environment?.dayLengthMs;
  if (day === undefined) return delay;
  if (work.hours) {
    const { startMs, endMs } = work.hours;
    if (now >= startMs) {
      const rest = work.restMs - ((now - startMs) % work.restMs);
      delay = now + rest < endMs ? rest : day - now + startMs;
    } else delay = startMs - now;
  }
  for (const { hours } of work.kinds) {
    const start = hours === "after-market" ? work.market?.endMs : hours?.startMs;
    if (start === undefined) continue;
    const until = start - now + (start <= now ? day : 0n);
    if (until < delay) delay = until;
  }
  return delay;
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
  perceived: (target: WorldEntity) => boolean,
  hungry: boolean,
  shopView: ShopView | undefined,
  known: ReadonlyMap<string, string>,
): readonly WorkOption[] {
  const work = policy.utility?.work;
  const resident = workResident(policy, actor.objectId);
  if (work === undefined || resident === undefined) return [];
  const now = timeOfDayAt(policy, time);
  const working = inHours(work.hours, now);

  const reach = BigInt(work.reach);
  const byId = new Map<string, WorldEntity>(state.entities.map((item) => [item.objectId, item]));
  const options: WorkOption[] = [];
  const map = shopView?.map;
  const underway = actor.errand;
  function travel(
    job: WorkDefinition,
    destination: string,
    details: WorldEntity["errand"] = { kind: job.kind },
  ) {
    if (!map || destination === actor.spaceId) return false;
    options.push({
      action: { kind: job.kind, words: job.words, workAct: "character.go" },
      target: undefined,
      need: BigInt(job.urgency),
      inPlace: true,
      destination,
      errand: details,
    });
    return true;
  }
  /**
   * Adds the option when the ordinary checks would pass for the actor standing at its target, and
   * says whether it did and the actor could get there. One it cannot walk to stays in the list, for
   * the scorer to record as unreachable.
   */
  const add = (
    job: WorkDefinition,
    target: WorldEntity | undefined,
    need: bigint,
    command: WorkCommand,
    within = reach,
    errand?: WorldEntity["errand"],
  ): boolean => {
    if (
      job.when &&
      command.type === job.act &&
      !meetsActivityCondition(state, actor, target, job.when)
    )
      return false;
    if (!command.type.startsWith("trade.") && !target) return false;
    if (!CONTAINMENT_PAYLOAD_SCHEMAS[command.type].safeParse(command.payload).success) return false;
    if (
      target !== undefined &&
      (!entityIsActive(target) ||
        target.spaceId !== actor.spaceId ||
        target.pose.frameId !== actor.pose.frameId ||
        target.pose.frameVersion !== actor.pose.frameVersion)
    )
      return false;
    const inPlace =
      (command.type === "shop.pay" && !underway?.returnTo) ||
      target === undefined ||
      distanceFloor(position, target.pose.coordinates) <= within;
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
    if (command.type === "shop.pay") {
      const map = shopView?.map;
      if (
        paymentRefusal(
          policy,
          standing,
          command.payload,
          actor.objectId,
          map?.carrying ? { ...map, ...withAmounts(map, policy.amounts, standing) } : map,
          true,
        )
      )
        return false;
    } else if (ordinaryRefusal(policy, standing, command.type, command.payload, actor.objectId))
      return false;
    const action: RoutineAction = Object.freeze({
      kind: job.kind,
      words: job.words,
      workAct: command.type,
      ...(target === undefined ? {} : { targetObjectId: target.objectId }),
    });
    options.push({
      action,
      target,
      need,
      inPlace,
      command,
      ...(errand && { errand: inPlace ? errand : underway }),
    });
    return inPlace || walkable(action, target);
  };
  const stores = new Map<string, string | undefined>();
  const mine = (kind: string) => {
    if (!stores.has(kind))
      stores.set(
        kind,
        carriedStore(state, { kind: "character", objectId: actor.objectId }, kind)?.objectId,
      );
    return stores.get(kind);
  };
  const quantity = (id: string | undefined) =>
    id === undefined ? 0 : (byId.get(id)?.resource?.quantity ?? 0);
  /** The offers it has open: it makes one at a time, and may make more when asked to in talk. */
  const offered = (state.trades ?? []).filter(
    (offer) => !isVisitorTradeOffer(offer) && offer.actorId === actor.objectId,
  );
  /** What its open offers may yet take from it together, which no other act or trade may spend. */
  const promised = (kind: string) =>
    offered.reduce(
      (sum, { give }) => (isTradeAmount(give) && give.kind === kind ? sum + give.quantity : sum),
      0,
    );
  const atDecision = time === state.simulationTime ? state : { ...state, simulationTime: time };
  const interests: WorkInterests = resident.goods ?? work.goods ?? { worth: {}, keeps: {} };
  const keptBack = (good: string) =>
    Object.hasOwn(interests.keeps, good) ? interests.keeps[good]! : 0;
  const worth = (good: string) => interests.worth[good]!;
  const held = (kind: string) => quantity(mine(kind));
  function weighed({ give, want }: TradeOffer) {
    if (!isTradeAmount(give) || !isTradeAmount(want)) return undefined;
    if (!Object.hasOwn(interests.worth, give.kind) || !Object.hasOwn(interests.worth, want.kind))
      return undefined;
    return { give, want };
  }
  const inventory = new Map<
    string,
    { stock: bigint; committed: bigint; worth: bigint; keeps: bigint }
  >();
  const assigned = work.kinds.filter((job) => resident.tasks.includes(job.kind));
  const jobs = assigned.filter(
    (job) =>
      working &&
      (job.hours === "after-market"
        ? work.market !== undefined && now >= work.market.endMs
        : inHours(job.hours, now)),
  );
  let offers: ReturnType<typeof offersHere> | undefined;
  function buy(job: WorkDefinition, foodOnly: boolean) {
    const trip = underway?.kind === job.kind ? underway : undefined;
    if (trip?.bought && trip.returnTo && trip.returnTo !== actor.spaceId)
      return travel(job, trip.returnTo, trip);
    const money = policy.shops?.money;
    if (!money || actor.movement?.status === "active") return false;
    const purseId = mine(money);
    if (!purseId) return false;
    const cash = valuation({ kind: money, objectId: purseId, quantity: 1 });
    if (!cash || cash.stock <= cash.keeps + cash.committed) return false;
    offers ??= offersHere(atDecision, policy, actor, byId, perceived, position, shopView);
    for (const { stock, unitPrice, payeeId, tills } of offers) {
      const kind = stock.resource?.kind;
      if (!kind || (foodOnly && kind !== "food")) continue;
      const good = valuation({ kind, objectId: stock.objectId, quantity: 1 });
      if (!good || (foodOnly ? good.stock > 0n : good.stock >= good.keeps)) continue;
      if (
        BigInt(unitPrice) * cash.worth > good.worth ||
        BigInt(unitPrice) > cash.stock - cash.keeps - cash.committed
      )
        continue;
      const receiveId = mine(kind);
      if (!receiveId) continue;
      for (const tillId of tills) {
        if (
          add(
            job,
            stock,
            BigInt(job.urgency),
            {
              type: "shop.pay",
              payload: {
                schemaVersion: 1,
                actorId: actor.objectId,
                purpose: "sale",
                quantity: 1,
                unitPrice,
                payeeId,
                stockId: stock.objectId,
                tillId,
                purseId,
                receiveId,
              },
            },
            0n,
            trip?.returnTo ? { ...trip, bought: true, loadId: receiveId } : undefined,
          )
        )
          return true;
      }
    }
    for (const { stockId, actorId } of policy.shops?.listings ?? []) {
      const destination = known.get(stockId);
      if (!destination || destination === actor.spaceId || actorId === actor.objectId) continue;
      const kind = byId.get(stockId)?.resource?.kind;
      if (!kind || !mine(kind) || (foodOnly && kind !== "food")) continue;
      const good = valuation({ kind, objectId: stockId, quantity: 1 });
      if (!good || (foodOnly ? good.stock > 0n : good.stock >= good.keeps)) continue;
      if (
        travel(job, destination, {
          kind: job.kind,
          returnTo: trip?.bought ? actor.spaceId : (trip?.returnTo ?? actor.spaceId),
        })
      )
        return true;
    }
    return false;
  }
  if (hungry)
    for (const job of assigned) if (job.act === "shop.pay" && buy(job, true)) return options;
  if (!working && work.hours && policy.environment?.dayLengthMs && map && resident.restObjectId) {
    const home = mannerOf(map, actor.objectId)?.home;
    const bed = byId.get(resident.restObjectId);
    if (home && bed?.spaceId === home && entityIsActive(bed)) {
      const here = home === actor.spaceId;
      const settled = here && distanceFloor(position, bed.pose.coordinates) <= reach;
      options.push({
        action: settled
          ? { kind: "rest" }
          : {
              kind: "going-home",
              words: "going home",
              workAct: "character.go",
              ...(here && { targetObjectId: bed.objectId }),
            },
        target: here && !settled ? bed : undefined,
        inPlace: !here || settled,
        need: 10000n,
        ...(!here && { destination: home }),
        ...(underway && { errand: underway }),
      });
    }
    return options;
  }
  for (const job of jobs) {
    switch (job.act) {
      case "amount.make": {
        const { recipeId, fromObjectIds, intoObjectId, times } = job;
        const workplace = byId.get(job.targetObjectId);
        if (!workplace) break;
        if (
          workplace.spaceId === actor.spaceId &&
          job.when &&
          !meetsActivityCondition(state, actor, workplace, job.when)
        )
          break;
        if (map) {
          const step = supply(state, policy, actor, job, known, map);
          if (step) {
            const loadId = step.shortage ? mine(step.shortage.good) : underway?.loadId;
            const details = { kind: job.kind, ...step.shortage, ...(loadId && { loadId }) };
            if (step.command)
              add(job, step.target, BigInt(job.urgency), step.command, reach, details);
            else travel(job, step.destination ?? step.target.spaceId, details);
            break;
          }
          if (workplace.spaceId !== actor.spaceId) {
            if (
              !(underway?.kind === job.kind && underway.good) &&
              (!resident.supplyObjectIds ||
                resident.supplyObjectIds.some((id) => known.has(id)) ||
                [...known.keys()].some(
                  (id) =>
                    !fromObjectIds.includes(id) &&
                    !policy.shops?.listings.some((row) => row.stockId === id),
                ))
            )
              travel(job, workplace.spaceId);
            break;
          }
        }
        add(job, byId.get(job.targetObjectId), BigInt(job.urgency), {
          type: job.act,
          payload: {
            schemaVersion: 1,
            actorId: actor.objectId,
            recipeId,
            fromObjectIds,
            times,
            ...(intoObjectId && { intoObjectId }),
          },
        });
        break;
      }
      case "resource.transfer":
        transfer(job);
        break;
      case "shop.pay":
        buy(job, false);
        break;
      case "trade.accept":
        trade(job);
        break;
      case "water.draw":
        drawWater(job);
        break;
      default:
        tendPlots(job);
        break;
    }
  }
  return options.sort((left, right) =>
    left.need === right.need ? 0 : left.need > right.need ? -1 : 1,
  );
  type PlotJob = Extract<WorkDefinition, { act: `plot.${string}` }>;
  function tendPlots(job: PlotJob): void {
    for (const plot of policy.plots?.entries ?? []) {
      if (job.plotId !== undefined && plot.id !== job.plotId) continue;
      const holder = plotHolder(policy, state, plot.id);
      const own = holder !== undefined && "actorId" in holder && holder.actorId === actor.objectId;
      const cursor = state.plots?.find((entry) => entry.plotId === plot.id);
      const plant = byId.get(plot.plantId);
      if (!plant) continue;
      const base = { schemaVersion: 1, plotId: plot.id, actorId: actor.objectId };
      if (job.act === "plot.claim") {
        if (!holder) add(job, plant, BigInt(job.urgency), { type: job.act, payload: base });
        continue;
      }
      if (!own) {
        const use = job.act.slice(5) as PlotUse;
        const grant = cursor?.grants.find((grant) => grant.actorId === actor.objectId);
        if (
          !holder ||
          !("personaId" in holder) ||
          !grant?.uses.includes(use) ||
          !resident!.helps?.includes(use)
        )
          continue;
      }
      const weigh = (bonus = 0n) => (BigInt(job.urgency) + bonus) / (own ? 1n : 2n);
      if (cursor?.fallow) {
        if (job.act === "plot.plant" && (cursor.seeds ?? 0) > 0)
          add(job, plant, weigh(), { type: job.act, payload: base });
        continue;
      }
      const food = quantity(plot.plantId);
      if (food > 0) {
        const toObjectId = own ? mine("food") : plot.foodObjectId;
        if (job.act === "plot.harvest" && toObjectId !== undefined)
          add(job, plant, weigh(), {
            type: job.act,
            payload: { ...base, toObjectId, quantity: food },
          });
        continue;
      }
      if (cropSpent(policy, state, plot.plantId)) {
        if (job.act === "plot.clear" && (cursor?.seeds ?? 0) > 0)
          add(job, plant, weigh(), { type: job.act, payload: base });
        continue;
      }
      if (job.act === "plot.water") water(job, plot, own, plant, base, weigh);
    }
  }
  function water(
    job: Extract<WorkDefinition, { act: "plot.water" }>,
    plot: PlotDeclaration,
    own: boolean,
    plant: WorldEntity,
    base: object,
    weigh: (bonus: bigint) => bigint,
  ) {
    const { below, to, unlessRain } = job;
    const fromObjectId = own ? mine("water") : plot.waterObjectId;
    // Its own can holds back what its open offer may take and the reserve it would leave.
    const kept = own && promised("water") > 0 ? promised("water") + keptBack("water") : 0;
    const usable = quantity(fromObjectId) - kept;
    if (usable <= 0 || state.weather.rainIntensity >= unlessRain) return;
    const settled =
      worldContinuousAt(state, policy, time, new Set([plot.plantId])).plants.find(
        (entry) => entry.objectId === plot.plantId,
      ) ?? state.ecology?.plants.find((entry) => entry.objectId === plot.plantId);
    if (settled === undefined || settled.wetness >= below) return;
    const wanted = Math.ceil((to - settled.wetness) / policy.plots!.wetnessPerWaterUnit);
    const dry = (BigInt(job.dryBonus) * BigInt(below - settled.wetness)) / BigInt(below);
    add(job, plant, weigh(dry), {
      type: "plot.water",
      payload: { ...base, fromObjectId, quantity: Math.min(usable, Math.max(1, wanted)) },
    });
  }
  /**
   * Fills its can at the nearest well or barrel it may draw from and can get to, when it is half empty
   * or more, or when an offer it would take waits for the water to pay it.
   */
  function drawWater(job: Extract<WorkDefinition, { act: "water.draw" }>): void {
    const can = mine("water");
    const water = policy.plots?.water;
    if (water === undefined || can === undefined) return;
    if (!water.vessels.some((vessel) => vessel.objectId === can)) return;
    const capacity = vesselCapacity(policy, can);
    if (
      BigInt(held("water")) * 10000n > BigInt(capacity) * BigInt(job.atMost) &&
      !offersTo().some(({ answer }) => answer === "wait")
    )
      return;
    const sources = water.sources
      .filter((id) => !job.sourceObjectId || job.sourceObjectId === id)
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
    const empty = (BigInt(job.emptyBonus) * BigInt(capacity - held("water"))) / BigInt(capacity);
    const within = reach < BigInt(water.reach) ? reach : BigInt(water.reach);
    for (const { entity: source } of sources) {
      const payload = {
        schemaVersion: 1,
        actorId: actor.objectId,
        sourceObjectId: source.objectId,
        vesselObjectId: can,
      };
      const command = { type: "water.draw", payload } as const;
      if (add(job, source, BigInt(job.urgency) + empty, command, within)) return;
    }
  }
  function transfer(job: Extract<WorkDefinition, { act: "resource.transfer" }>) {
    const { good: kind } = job;
    const fromObjectId = mine(kind);
    const toObjectId = job.targetObjectId ?? resident!.storeObjectId;
    const spare = held(kind) - keptBack(kind) - promised(kind);
    const amount = job.quantity ?? spare;
    if (!fromObjectId || !toObjectId || amount <= 0 || amount > spare) return;
    const destination = byId.get(toObjectId);
    if (destination && travel(job, destination.spaceId, { kind: job.kind, loadId: fromObjectId }))
      return;
    add(job, destination, BigInt(job.urgency), {
      type: job.act,
      payload: { schemaVersion: 1, fromObjectId, toObjectId, kind, quantity: amount },
    });
  }
  /** Answers the first offer made to it, else takes back an offer it cannot keep, else makes one. */
  function trade(job: Extract<WorkDefinition, { act: "trade.accept" }>): void {
    const base = { schemaVersion: 1, actorId: actor.objectId };
    const say = (need: bigint, type: WorkCommand["type"], payload: object) =>
      add(job, undefined, need, { type, payload: { ...base, ...payload } });
    for (const { offer, answer } of offersTo()) {
      if (answer === "wait") continue;
      const before = options.length;
      const receiveObjectId = isTradeAmount(offer.give) ? mine(offer.give.kind) : undefined;
      if (answer === "accept")
        say(BigInt(job.urgency), "trade.accept", {
          tradeId: offer.tradeId,
          ...(receiveObjectId && { receiveObjectId }),
        });
      // Goods that moved since the offer was made cannot settle it, so it is turned down.
      if (options.length === before)
        say(BigInt(job.urgency), "trade.decline", { tradeId: offer.tradeId });
      return;
    }
    for (const offer of offered) {
      const recipient = "toActorId" in offer ? offer.toActorId : offer.toPersonaId;
      if (
        dealRefused(policy, atDecision, actor.objectId, recipient) ||
        spendsDelivery(
          policy,
          atDecision,
          { kind: "character", objectId: actor.objectId },
          offer.give,
        )
      ) {
        say(BigInt(job.urgency), "trade.withdraw", { tradeId: offer.tradeId });
        return;
      }
      const sides = weighed(offer);
      // Its interests say nothing of any other thing: it stands by such an offer, made when asked to.
      if (sides === undefined) continue;
      const { give, want } = sides;
      const told = "toActorId" in offer;
      const wanting = held(want.kind) < keptBack(want.kind);
      // One it made of its own accord comes out of what it does not keep, wherever its goods went since.
      const spare = held(give.kind) - (told ? 0 : keptBack(give.kind));
      const keeping =
        told ||
        byId.get(want.objectId)?.heldBy !== undefined ||
        goodsHere(offer.toPersonaId, want.kind)?.objectId === want.objectId;
      if (spare < promised(give.kind) || !wanting || !keeping) {
        say(BigInt(job.urgency), "trade.withdraw", { tradeId: offer.tradeId });
        return;
      }
    }
    if (offered.length > 0) return;
    const { market } = work!;
    if (
      job.offerUrgency === undefined ||
      market === undefined ||
      now < market.startMs ||
      now >= market.endMs
    )
      return;
    if ((state.trades?.length ?? 0) >= tradeLimits(policy).open) return;
    const goods = Object.keys(interests.worth).sort();
    for (const want of goods)
      for (const give of goods) {
        if (give === want) continue;
        if (held(want) >= keptBack(want)) continue;
        // An even swap by its own worth: one of the dearer good for as much of the other as it buys.
        const dearer = worth(want) >= worth(give);
        const ratio = Math.floor(dearer ? worth(want) / worth(give) : worth(give) / worth(want));
        const [wanted, given] = dearer ? [1, ratio] : [ratio, 1];
        if (held(give) - keptBack(give) < given) continue;
        const giveObjectId = mine(give);
        const receiveObjectId = mine(want);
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
          say(BigInt(job.offerUrgency), "trade.offer", {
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
  function goodsHere(personaId: string, kind: string) {
    const holder = visitorTradeHolder(policy, state, personaId, kind);
    return holder?.spaceId === actor.spaceId ? holder : undefined;
  }
  /** The open offers made to it, in order, each with its answer; none when it does not trade. */
  function offersTo() {
    if (!jobs.some((job) => job.act === "trade.accept")) return [];
    return (state.trades ?? []).flatMap((offer) =>
      "toActorId" in offer && offer.toActorId === actor.objectId
        ? [{ offer, answer: answerTo(offer) }]
        : [],
    );
  }
  /** Count across stores, including goods received by hand, once per kind in this decision. */
  function valuation(side: TradeSide) {
    const amount = isTradeAmount(side);
    const key = amount ? side.kind : byId.get(side.objectId)?.archetypeId;
    if (!key) return undefined;
    const id = amount ? `amount:${key}` : `thing:${key}`;
    const quantity = amount ? side.quantity : 1;
    const cached = inventory.get(id);
    if (cached) return { id, quantity, ...cached };
    const rate = amount
      ? Object.hasOwn(interests.worth, key)
        ? { worth: worth(key), keeps: keptBack(key) }
        : undefined
      : interests.things?.find((item) => item.archetypeId === key);
    if (!rate) return undefined;
    const matches = (entry: TradeSide) =>
      isTradeAmount(entry)
        ? amount && entry.kind === key
        : !amount && byId.get(entry.objectId)?.archetypeId === key;
    const committed = offered.reduce(
      (sum, { give }) =>
        matches(give) ? sum + BigInt(isTradeAmount(give) ? give.quantity : 1) : sum,
      0n,
    );
    const who = { kind: "character", objectId: actor.objectId } as const;
    let stock = 0n;
    for (const entity of state.entities) {
      if (amount ? entity.resource?.kind !== key : entity.archetypeId !== key) continue;
      const item = amount
        ? { objectId: entity.objectId, kind: key, quantity: 1 }
        : { objectId: entity.objectId };
      if (tradeGoods(policy, state, who, item))
        stock += BigInt(amount ? entity.resource!.quantity : 1);
    }
    const info = { stock, committed, worth: BigInt(rate.worth), keeps: BigInt(rate.keeps) };
    inventory.set(id, info);
    return { id, quantity, ...info };
  }
  function answerTo(offer: TradeOffer): "accept" | "decline" | "wait" {
    const sender = isVisitorTradeOffer(offer) ? offer.personaId : offer.actorId;
    if (dealRefused(policy, atDecision, actor.objectId, sender)) return "decline";
    const { give, want } = offer;
    const gets = valuation(give);
    const pays = valuation(want);
    if (!gets || !pays || gets.id === pays.id) return "decline";
    const value = BigInt(gets.quantity) * gets.worth * (gets.stock < gets.keeps ? 2n : 1n);
    if (value < BigInt(pays.quantity) * pays.worth) return "decline";
    if (!isTradeAmount(want) && offered.some(({ give }) => give.objectId === want.objectId))
      return "decline";
    const can = mine("water");
    const capacity =
      can !== undefined && policy.plots?.water?.vessels.some((vessel) => vessel.objectId === can)
        ? vesselCapacity(policy, can)
        : undefined;
    if (
      isTradeAmount(give) &&
      give.kind === "water" &&
      capacity !== undefined &&
      held("water") + gets.quantity > capacity
    )
      return "decline";
    const required = pays.keeps + pays.committed + BigInt(pays.quantity);
    if (pays.stock >= required) return "accept";
    return isTradeAmount(want) &&
      want.kind === "water" &&
      jobs.some((job) => job.act === "water.draw") &&
      capacity !== undefined &&
      BigInt(capacity) >= required &&
      (!work!.hours || now + work!.restMs < work!.hours.endMs)
      ? "wait"
      : "decline";
  }
}
