// test-tier: 0
// test-seconds: 15
// test-claim: with no model, Wickerfold's growers water, draw, harvest, clear, plant, store and answer
//  offers of their own accord, each act caused by its decision, and a day by hours equals it in one go
import { sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, runScenario } from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";

type Rec = Record<string, unknown>;
const HOUR = 3_600_000n;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
const pack = await loadPack(`${REPO_ROOT}/worlds/wickerfold`);
const day = pack.scenarios.find((file) => file.name === "wickerfold-day")!.document as Rec;

async function live(steps: unknown[], extra: Rec = {}) {
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  const scenario = { ...day, assertions: [], name: "residents", steps, ...extra };
  const ran = await runScenario(
    { artifact: built.value.artifact, source: pack.source, scenario },
    ports,
  );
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
    "12.2 resource.transferred 3",
    "12.2 plot.seeds-gathered 3",
    "12.3 plot.cleared",
    "12.3 plot.planted",
    "16.4 resource.transferred 1",
  ]);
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
    ["trade.declined", "wick.trade-hollis-dellis"],
    ["trade.settled", "wick.trade-emmeline-corwin"],
  ]);
  const { summary } = await live(day.steps as unknown[], { recording: "summarised" });
  expect((summary as Rec).conservation).toEqual({
    check: "resource.quantity-conservation@1",
    violation: null,
  });
});
