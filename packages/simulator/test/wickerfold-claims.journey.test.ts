// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 12
// test-claim: Wickerfold's growers lose an untended plot at its deadline, crop restarted and cause
//  recorded, keep a tended one, and give up and claim plots by command; a visitor's ends the same way
import {
  plotHolder,
  validatePlots,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { applyVisitorPlotFact, decideVisitorPlot, sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, plotAwayReport, runScenario } from "../src/index.js";
import { quietWickerfold } from "./fixtures/quiet-wickerfold.js";

type Rec = Record<string, unknown>;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
// Its growers have no working day here: one that works tends its own plot, so none would lapse.
const pack = await quietWickerfold();
const POLICY = "policies/behavior.json";
const policy = (decodeResource(pack.source.resources[POLICY]!, POLICY) as { policy: Rec })
  .policy as unknown as WorldBehaviorPolicy;
const day = pack.scenarios.find((file) => file.name === "wickerfold-day")!.document as Rec;
const DAY = 86_400_000n;
/** When the world is born: its growers' claims were last tended then. */
const EPOCH = 100_000n;

async function execute(steps: unknown[]) {
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  const scenario = { ...day, assertions: [], name: "wickerfold-claims", steps };
  const result = await runScenario(
    { artifact: built.value.artifact, source: pack.source, scenario },
    ports,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const run = result.value.bundle.runs[0]!;
  const outcomes = Object.fromEntries(
    (run.commands as readonly Rec[])
      .filter((command) => command.role === "command")
      .map((command) => {
        const outcome = command.outcome as Rec;
        return [command.step, outcome.status === "accepted" ? "accepted" : outcome.check];
      }),
  );
  return { state: run.finalState, events: run.events as unknown as Rec[], outcomes };
}
const act = (key: string, type: string, actor: string, plot: string, more: Rec = {}) => ({
  key,
  kind: "command",
  type,
  version: 1,
  payload: { actorId: `wick.${actor}`, plotId: `wick.plot-${plot}`, ...more },
  via: { actor: `wick.${actor}`, capability: "wick.tend@1" },
});
const until = (key: string, to: bigint) => ({ key, kind: "advance", mode: "fast-forward", to });
const holder = (state: WorldState, plot: string) => plotHolder(policy, state, `wick.plot-${plot}`);
const crop = (state: WorldState, id: string) =>
  state.ecology!.plants.find((entry) => entry.objectId === `wick.crop-${id}`)!;

it("lapses a grower's untended plot at its deadline and keeps one its rule says was tended", async () => {
  const run = await execute([
    until("day-10", 10n * DAY),
    act("bettany-waters", "plot.water", "bettany", "bettany", {
      fromObjectId: "wick.can-bettany",
      quantity: 1,
    }),
    act("bettany-second", "plot.claim", "bettany", "green-1"),
    act("corwin-taken", "plot.claim", "corwin", "bettany"),
    act("corwin-not-his", "plot.release", "corwin", "bettany"),
    act("emmeline-leaves", "plot.release", "emmeline", "emmeline"),
    act("emmeline-moves", "plot.claim", "emmeline", "green-2"),
    until("day-34", 35n * DAY - 1n),
    act("dellis-waters", "plot.water", "dellis", "dellis", {
      fromObjectId: "wick.can-dellis",
      quantity: 1,
    }),
    until("day-36", 36n * DAY),
    act("corwin-late", "plot.water", "corwin", "corwin", {
      fromObjectId: "wick.can-corwin",
      quantity: 1,
    }),
    act("fennick-claims", "plot.claim", "fennick", "corwin"),
  ]);
  expect(run.outcomes).toEqual({
    "bettany-waters": "accepted",
    "bettany-second": "plot.holding@1",
    "corwin-taken": "plot.held@1",
    "corwin-not-his": "plot.release@1",
    "emmeline-leaves": "accepted",
    "emmeline-moves": "accepted",
    "dellis-waters": "accepted",
    "corwin-late": "plot.permission@1",
    "fennick-claims": "accepted",
  });
  const lapsed = run.events.filter((event) => event.type === "claim.lapsed");
  // Everyone but Bettany, Dellis and Emmeline, who holds a bed on the green since day 10.
  expect(lapsed.length).toBe(21);
  expect(new Set(lapsed.map((event) => event.simulationTime))).toEqual(
    new Set([EPOCH + 35n * DAY]),
  );
  expect(
    lapsed.find((event) => (event.payload as Rec).plotId === "wick.plot-corwin"),
  ).toMatchObject({
    payload: {
      place: "plot",
      objectId: "wick.crop-corwin",
      holders: ["wick.corwin"],
      tendedAt: EPOCH,
      tendedBy: "wick.corwin",
      act: "claim",
      standing: "restarts",
    },
  });
  const { state } = run;
  // Corwin's crop has grown for a day since it restarted; Bettany's went on and spoiled.
  expect(crop(state, "corwin").growingMs).toBeLessThanOrEqual(DAY);
  expect(crop(state, "bettany").stage).toBe(3);
  expect(
    ["bettany", "dellis", "emmeline", "green-2", "corwin", "fennick"].map((plot) =>
      holder(state, plot),
    ),
  ).toEqual([
    { actorId: "wick.bettany" },
    { actorId: "wick.dellis" },
    undefined,
    { actorId: "wick.emmeline" },
    { actorId: "wick.fennick" },
    undefined,
  ]);
  expect(state.claims?.map(({ id, act, deadline }) => [id, act, deadline / DAY])).toEqual([
    ["wick.plot-bettany", "water", 45n],
    ["wick.plot-corwin", "claim", 71n],
    ["wick.plot-dellis", "water", 69n],
    ["wick.plot-green-2", "claim", 45n],
  ]);
});

it("ends a visitor's claim by their act as the pack says, and warns them before it lapses", async () => {
  const STILE = "wick.plot-green-1";
  const a = { personaId: "persona.a", spaceId: "wick.village" };
  const b = { ...a, personaId: "persona.b" };
  // The rain has the bed ripe on some day of the first ten.
  let ripe: WorldState | undefined;
  for (let at = 4n; ripe === undefined && at < 11n; at += 1n) {
    const { state } = await execute([until("ripe", at * DAY)]);
    if (state.entities.find((entry) => entry.objectId === "wick.crop-green-1")!.resource!.quantity)
      ripe = state;
  }
  const act = (rules: WorldBehaviorPolicy, state: WorldState, who: typeof a, kind: string) => {
    const decided = decideVisitorPlot(rules, state, who, { kind, plotId: STILE } as never);
    if (!decided.ok) throw new Error(decided.code);
    // What the journal records replays to the same state without the pack's rule.
    expect(applyVisitorPlotFact(state, decided.fact)).toEqual(decided.state);
    return decided.state;
  };
  const claimed = act(policy, ripe!, a, "plot-claim");
  const claim = claimed.claims!.find((entry) => entry.id === STILE)!;
  expect(claim.deadline - ripe!.simulationTime).toBe(35n * DAY);
  expect(() => act(policy, claimed, b, "plot-release")).toThrow("not-holder");

  const food = (state: WorldState) =>
    state.entities.find((entry) => entry.objectId === "wick.crop-green-1")!.resource!.quantity;
  const left = act(policy, claimed, { ...a, spaceId: "elsewhere" }, "plot-release");
  expect([food(claimed), food(left), crop(left, "green-1").stage]).toEqual([3, 0, 0]);
  expect(left.claims?.some((entry) => entry.id === STILE)).toBe(false);
  expect(holder(act(policy, left, b, "plot-claim"), "green-1")).toEqual({ personaId: "persona.b" });

  // A pack whose crops stay leaves the food for whoever claims next.
  const plots = { ...policy.plots!, claims: { standing: "stays" } } as const;
  const kept = act({ ...policy, plots }, claimed, a, "plot-release");
  expect([food(kept), kept.plots!.find((entry) => entry.plotId === STILE)]).toEqual([
    3,
    { plotId: STILE, grants: [], seeds: 1 },
  ]);

  const report = (until: bigint) =>
    plotAwayReport({ events: [], objectIds: [STILE], since: 0n, until, claim }).lines;
  expect(report(claim.warnAt - 1n)).toEqual([]);
  expect(report(claim.warnAt)[0]).toMatch(
    /^The claim on wick\.plot-green-1 lapses at Day \d+ 00:00 unless it is tended\.$/u,
  );

  // A warning must come before the lapse, and tending must name acts a holder can do.
  for (const wrong of [{ warnMs: 35 * Number(DAY) }, { tending: ["sing"] }, { tending: [] }]) {
    const lapse = { ...policy.plots!.claims!.lapse, ...wrong };
    const claims = { standing: "restarts", lapse };
    expect(() => validatePlots({ ...policy.plots, claims }, policy.ecology)).toThrow();
  }
});
