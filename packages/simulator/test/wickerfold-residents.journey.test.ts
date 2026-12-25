// test-tier: 0
// test-seconds: 15
// test-claim: with no model, Wickerfold's growers water, draw, harvest, clear, plant, store and answer
//  offers of their own accord, each act caused by its decision, and a day by hours equals it in one go
import type { CommandId, ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  type LearnedCognition,
  TRADE_PAYLOAD_SCHEMAS,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { decideVisitorPlot, decideVisitorTrade, scoreUtility, sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, runScenario } from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";
import { answer } from "./fixtures/visitor-world.js";

type Rec = Record<string, unknown>;
const HOUR = 3_600_000n;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
const pack = await loadPack(`${REPO_ROOT}/worlds/wickerfold`);
const day = pack.scenarios.find((file) => file.name === "wickerfold-day")!.document as Rec;

async function live(steps: unknown[], extra: Rec = {}, source = pack.source) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  const { rules, ...rest } = day;
  const scenario = {
    ...rest,
    // The day runs none of the pack's rules; a test that adds its own runs them.
    ...(source === pack.source && { rules }),
    ...{ assertions: [], name: "residents", steps, ...extra },
  };
  const ran = await runScenario({ artifact: built.value.artifact, source, scenario }, ports);
  if (!ran.ok) throw new Error(JSON.stringify(ran.error));
  return ran.value.bundle.runs[0]!;
}
const until = (to: bigint) => ({ key: `to-${to}`, kind: "advance", mode: "fast-forward", to });

type Event = {
  type: string;
  simulationTime: bigint;
  payload: Rec;
  attribution: { effectiveActorId: string; immediateCauseId: string };
};
const events = (run: Awaited<ReturnType<typeof live>>) => run.events as unknown as Event[];

/** What `who` did, as "hour type quantity", beside the walking and choosing. */
const acts = (run: Awaited<ReturnType<typeof live>>, who: string) =>
  events(run)
    .filter(
      ({ type, attribution }) =>
        attribution.effectiveActorId === who &&
        /^(plot|trade)\.|^resource\.transferred$/.test(type),
    )
    .map(({ simulationTime, type, payload }) => {
      const at = (Number(simulationTime) / Number(HOUR)).toFixed(1);
      return [at, type, payload.quantity].filter((part) => part !== undefined).join(" ");
    });

it("lives a day of work the same by hours as in one go, each act caused by its decision", async () => {
  const whole = await live([until(24n * HOUR)]);
  const hourly = await live(
    Array.from({ length: 24 }, (_, hour) => until(BigInt(hour + 1) * HOUR)),
  );
  expect({ ...hourly.finalState, revision: 0 }).toEqual({ ...whole.finalState, revision: 0 });
  expect(whole.replay.matches).toBe(true);
  expect(hourly.replay.matches).toBe(true);
  expect(acts(whole, "wick.bettany")).toEqual([
    "6.0 plot.watered 10",
    "6.1 resource.transferred 10",
    "12.0 resource.transferred 3",
    "12.0 plot.seeds-gathered 3",
    "12.1 plot.cleared",
    "12.2 plot.planted",
    "16.0 resource.transferred 1",
  ]);
  // Her work keeps her own claim: it lapses from her last act on the plot, not from the world's birth.
  const { claims } = whole.finalState;
  expect(claims!.find(({ id }) => id === "wick.plot-bettany")).toMatchObject({
    tendedBy: "wick.bettany",
    act: "plant",
  });
  // The recorded choice names the act it caused, and the act names that choice as its cause.
  const links = new Set(
    (
      whole.decisions as unknown as { decision: { objectId: string; outcomeLinks: string[] } }[]
    ).flatMap(({ decision }) =>
      decision.outcomeLinks.map((link) => `${decision.objectId} ${link.split(":").at(-1)}`),
    ),
  );
  const worked = events(whole).filter(({ type }) => /^plot\.|^resource\.transferred$/.test(type));
  expect(worked).toHaveLength(88);
  expect(
    worked
      .map(({ attribution }) => `${attribution.effectiveActorId} ${attribution.immediateCauseId}`)
      .filter((cause) => !links.has(cause)),
  ).toEqual([]);
});

it("answers a call at work by its own rule, and works on as if nobody had called", async () => {
  const source = structuredClone(pack.source) as { manifest: Rec; resources: Rec };
  const [bettany, corwin] = ["wick.bettany", "wick.corwin"];
  // Corwin calls when he sees her set out for her plot, and she turns to him.
  for (const rule of [
    answer(corwin, "sight", "movement.started", bettany, "character.call", { text: "Morning!" }),
    answer(bettany, "sound", "character.called", corwin, "character.turn", { towardId: corwin }),
  ]) {
    const [id, path] = [`${rule.id}-work`, `rules/${rule.id}.json`];
    const bytes = encodeResource({
      ...rule,
      id,
      budget: { ...rule.budget, cooldownMs: 24n * HOUR },
    });
    source.resources[path] = bytes;
    (source.manifest.rules as Rec[]).push({ id, version: 1, path, sha256: sha256Hex(bytes) });
  }
  const called = await live([until(7n * HOUR)], {}, source as unknown as typeof pack.source);
  const did = events(called).filter(({ type }) => type.startsWith("character."));
  expect(did.map(({ payload }) => payload.objectId)).toEqual([corwin, bettany]);
  // As on the day nobody called.
  expect(acts(called, bettany)).toEqual(["6.0 plot.watered 10", "6.1 resource.transferred 10"]);
});

it("leaves the watering to the rain, and answers an offer by what it is worth", async () => {
  const run = await live([
    {
      key: "rain",
      kind: "command",
      type: "world.weather.set",
      version: 2,
      payload: { rainIntensity: 10_000 },
      via: { actor: "wick.weathervane", capability: "wick.sky-reading@1" },
    },
    until(7n * HOUR),
  ]);
  expect(events(run).filter((event) => event.type === "plot.watered")).toEqual([]);

  const traded = await live(day.steps as unknown[]);
  const answers = events(traded)
    .filter((event) => event.type === "trade.settled" || event.type === "trade.declined")
    .map(({ type, payload }) => [type, payload.tradeId]);
  // Water is worth one and food three: three water for a food is fair, nine is not.
  expect(answers).toEqual([
    ["trade.settled", "wick.trade-emmeline-corwin"],
    ["trade.declined", "wick.trade-hollis-dellis"],
  ]);
  const { summary } = await live(day.steps as unknown[], { recording: "summarised" });
  expect((summary as Rec).conservation).toEqual({
    check: "resource.quantity-conservation@1",
    violation: null,
  });
});

it("offers a visitor only what it can keep to: within its reserve, its space and an id's length", async () => {
  const path = "policies/behavior.json";
  const authored = decodeResource(pack.source.resources[path]!, path) as {
    policy: WorldBehaviorPolicy;
  };
  const SORREL = "wick.sorrel";
  // Sorrel with nothing else to do, so its choice is its trade.
  const residents = [{ actorId: SORREL, tasks: ["trade"] }];
  const utility = authored.policy.utility!;
  const policy = {
    ...authored.policy,
    utility: { ...utility, work: { ...utility.work!, residents } },
  } as unknown as WorldBehaviorPolicy;
  const visitor = { personaId: "persona.a", spaceId: "wick.village" };
  const noon = (await live([until(12n * HOUR + HOUR / 2n)])).finalState as WorldState;
  const claim = decideVisitorPlot(policy, noon, visitor, {
    kind: "plot-claim",
    plotId: "wick.plot-green-1",
  });
  if (!claim.ok) throw new Error(claim.reason);
  // The visitor has food to pay with, and Sorrel ten water and none of it.
  const holding: Record<string, number> = {
    "wick.basket-green-1": 3,
    "wick.basket-sorrel": 0,
    "wick.can-sorrel": 10,
  };
  const change = (state: WorldState, id: string, fields: Rec) => ({
    ...state,
    entities: state.entities.map((item) => (item.objectId === id ? { ...item, ...fields } : item)),
  });
  const state = Object.entries(holding).reduce<WorldState>(
    (now, [id, quantity]) =>
      change(now, id, {
        resource: { ...now.entities.find((item) => item.objectId === id)!.resource!, quantity },
      }) as WorldState,
    { ...claim.state, trades: [] },
  );
  const chosen = (now: WorldState, who = SORREL, by = policy) => {
    const actor = now.entities.find((item) => item.objectId === who)!;
    return scoreUtility(now, actor, now.simulationTime, by, "command" as CommandId).work?.command;
  };
  const made = chosen(state);
  expect(made).toMatchObject({
    type: "trade.offer",
    payload: { give: { kind: "water", quantity: 3 }, want: { kind: "food", quantity: 1 } },
  });
  const { schemaVersion: _version, ...offer } = made!.payload;
  type Trades = NonNullable<WorldState["trades"]>;
  const open = { ...state, trades: [offer] as unknown as Trades };
  expect(chosen(open)).toBeUndefined();

  // Ten water, two of it kept and three promised: five may be paid for a food, six may not.
  const asks = (quantity: number) => ({
    ...state,
    trades: [
      offer,
      {
        tradeId: "visitor-offer-1",
        personaId: visitor.personaId,
        give: { objectId: "wick.basket-green-1", kind: "food", quantity: 1 },
        receiveObjectId: "wick.can-green-1",
        toActorId: SORREL,
        want: { objectId: "wick.can-sorrel", kind: "water", quantity },
      },
    ] as unknown as Trades,
  });
  expect(chosen(asks(5))?.type).toBe("trade.accept");
  expect(chosen(asks(6))?.type).toBe("trade.decline");
  // A second offer it has open, first in order, promises one more: now only four may be paid.
  const second = {
    tradeId: "a-first-offer",
    actorId: SORREL,
    give: { objectId: "wick.can-sorrel", kind: "water", quantity: 1 },
    receiveObjectId: "wick.basket-sorrel",
    toActorId: "wick.ansel",
    want: { objectId: "wick.basket-ansel", kind: "food", quantity: 1 },
  };
  const both = (quantity: number) => {
    const now = asks(quantity);
    return { ...now, trades: [second, ...now.trades] as unknown as Trades };
  };
  expect(chosen(both(4))?.type).toBe("trade.accept");
  expect(chosen(both(5))?.type).toBe("trade.decline");

  // It deals in food and water alone: a neighbour's logs are declined however many they are, an offer
  // of its own for logs stands, and a visitor who names it by a handle is told so.
  const logs = { objectId: "wick.logs", kind: "log", quantity: 1_000 };
  const forLogs = { ...second, want: logs };
  const neighbours = { ...second, actorId: "wick.ansel", give: logs, toActorId: SORREL };
  const trading = (trade: Rec) => ({ ...state, trades: [trade] as unknown as Trades });
  expect(chosen(trading(neighbours))?.type).toBe("trade.decline");
  expect(chosen(trading(forLogs))).toBeUndefined();
  const amounts = { kinds: [{ kind: "log", one: "log", many: "logs", splits: true }] };
  const asking = {
    ...visitor,
    partyOf: (to: string) => (to === "seen-sorrel" ? SORREL : undefined),
  };
  const ask = { kind: "trade-offer", giveQuantity: 1, want: "log", wantQuantity: 1 } as const;
  const told = (to: string) =>
    decideVisitorTrade({ ...policy, amounts } as never, state, asking, {
      ...ask,
      to,
      give: "food",
    });
  expect(told("seen-sorrel")).toMatchObject({
    code: "unknown-party",
    reason: expect.stringContaining("only food and water"),
  });
  expect(told(SORREL)).toMatchObject({ reason: expect.stringContaining("Nobody of that name") });
  // Nor may an offer to a visitor name anything else.
  const toVisitor = { ...made!.payload, give: logs };
  expect(TRADE_PAYLOAD_SCHEMAS["trade.offer"].safeParse(toVisitor).success).toBe(false);

  // Six water in the can, two kept: an offer for five waits, so the can is filled though over half
  // full; one for four is taken at once, and without an offer there is no draw.
  const drawing = {
    ...policy,
    utility: {
      ...policy.utility!,
      work: {
        ...policy.utility!.work!,
        residents: [{ actorId: SORREL, tasks: ["draw", "trade"] }],
      },
    },
  } as unknown as WorldBehaviorPolicy;
  const six = (now: WorldState, trades: Trades) =>
    change({ ...now, trades }, "wick.can-sorrel", {
      resource: { kind: "water", quantity: 6 },
    }) as WorldState;
  const asked = (quantity: number) => six(state, [asks(quantity).trades[1]!] as unknown as Trades);
  expect(chosen(asked(5), SORREL, drawing)?.type).toBe("water.draw");
  // A nearer source shut in a box is passed over for the next that holds water.
  const water = { resource: { kind: "water", quantity: 9 } };
  const wells = policy.plots!.water!.sources.reduce<WorldState>(
    (now, id) => change(now, id, water) as WorldState,
    asked(5),
  );
  const nearest = chosen(wells, SORREL, drawing)!.payload.sourceObjectId as string;
  const shut = change(wells, nearest, { containment: { containerId: "wick.larder" } });
  const next = chosen(shut as WorldState, SORREL, drawing);
  expect(next).toMatchObject({ type: "water.draw" });
  expect(next!.payload.sourceObjectId).not.toBe(nearest);
  // So is one too broad to walk up to, seen from beyond its reach.
  const far = wells.entities.find((item) => item.objectId === SORREL)!;
  const walking = change(wells, SORREL, {
    pose: { ...far.pose, coordinates: [28_000n, 9_000n] },
  }) as WorldState;
  const walkedTo = (now: WorldState) => {
    const actor = now.entities.find((item) => item.objectId === SORREL)!;
    const command = "command" as CommandId;
    return scoreUtility(now, actor, now.simulationTime, drawing, command).trace.selectedAction;
  };
  const near = walkedTo(walking);
  expect(near.kind).toBe("draw-water");
  const broad = walkedTo(
    change(walking, near.targetObjectId!, { blockingRadius: 100n }) as WorldState,
  );
  expect(broad.kind).toBe("draw-water");
  expect(broad.targetObjectId).not.toBe(near.targetObjectId);
  expect(chosen(asked(4), SORREL, drawing)?.type).toBe("trade.accept");
  expect(chosen(six(state, []), SORREL, drawing)?.type).toBe("trade.offer");

  // The visitor's bed grows elsewhere: no offer is made there, and one made is taken back.
  const away = (now: WorldState) =>
    change(now, "wick.crop-green-1", { spaceId: "wick.private" }) as WorldState;
  expect(chosen(away(state))).toBeUndefined();
  expect(chosen(away(open))?.type).toBe("trade.withdraw");

  // A resident's id may be nearly as long as an offer's: the offer's stays valid, and does not hold it.
  const long = "s".repeat(500);
  const renamed = <T>(value: T): T =>
    JSON.parse(
      JSON.stringify(value, (_key, item) =>
        typeof item === "bigint" ? `${item}n` : item,
      ).replaceAll(`"${SORREL}"`, `"${long}"`),
      (_key, item) => (/^-?\d+n$/u.test(item) ? BigInt(item.slice(0, -1)) : item),
    );
  const bounded = chosen(renamed(state), long, renamed(policy));
  expect(TRADE_PAYLOAD_SCHEMAS["trade.offer"].safeParse(bounded!.payload).success).toBe(true);
  expect(bounded!.payload.tradeId).not.toContain(long);
  expect(made!.payload.tradeId).not.toContain(SORREL);
});

it("does its work before what it wants with a thing it was told of, and that when idle", async () => {
  const path = "policies/behavior.json";
  const { policy: authored } = decodeResource(pack.source.resources[path]!, path) as {
    policy: WorldBehaviorPolicy;
  };
  const BETTANY = "wick.bettany" as ObjectId;
  const LARDER = "wick.larder" as ObjectId;
  const thingId = "wick.lantern" as ObjectId;
  const policy: WorldBehaviorPolicy = {
    ...authored,
    utility: {
      ...authored.utility!,
      wants: [{ actorId: BETTANY, thingId, want: "look", weight: 10_000 }],
    },
  };
  const dawn = (await live([until(6n * HOUR - 1n)])).finalState as WorldState;
  const belief = { ref: "learned:told", actorId: BETTANY, thingId, placeId: LARDER };
  const learned = {
    schemaVersion: 1,
    source: "learned",
    entries: [],
    whereabouts: [{ ...belief, value: 9_000, effectiveAt: 0n as SimTimeMs, seen: false }],
  } as unknown as LearnedCognition;
  const chosen = (time: bigint, wetness = 0) => {
    const entities = dawn.entities
      // With no roof to seek, being wet leaves her nothing to seek at all.
      .filter((item) => item.shelter === undefined || item.objectId === LARDER)
      .map((item) =>
        item.objectId === BETTANY ? { ...item, needs: { ...item.needs!, wetness } } : item,
      );
    const state = { ...dawn, entities } as WorldState;
    const actor = entities.find((item) => item.objectId === BETTANY)!;
    const command = "command" as CommandId;
    const { trace } = scoreUtility(state, actor, time as SimTimeMs, policy, command, learned);
    const wanted = trace.candidates.find(({ action }) => action.kind === "look-for");
    expect(wanted).toMatchObject({ action: { targetObjectId: LARDER, thingId } });
    expect(wanted!.excludedReason).toBeUndefined();
    return trace.selectedAction.kind;
  };
  expect(chosen(6n * HOUR - 1n)).toBe("look-for");
  expect(chosen(6n * HOUR)).toBe("water-plot");
  expect(chosen(6n * HOUR, 8_000)).toBe("water-plot");
});
