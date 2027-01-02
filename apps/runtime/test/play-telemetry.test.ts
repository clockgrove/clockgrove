// test-tier: 1
// test-seconds: 1
// test-claim: Timed play answers reach OTLP once with independent world and model waits before the collector responds.
// test-reason: Exercises the real HTTP exporter against a loopback collector.
import { expect, it } from "vitest";
import { installRuntimeClock } from "../src/clock.js";
import { installEngineTelemetry, observePlay } from "../src/engine-telemetry.js";
import {
  identifyPlayTool,
  includeOwnerMetrics,
  measuredOwner,
  playAnswer,
  playWait,
  playWorld,
  withPlayMetrics,
} from "../src/play-metrics.js";
import { playCollector } from "./play-collector.js";

it("exports timed acts without waiting for collector acknowledgement", async ({
  onTestFinished,
}) => {
  const finish = Promise.withResolvers<void>();
  const collector = await playCollector(finish.promise);
  const pending: Promise<unknown>[] = [];
  installEngineTelemetry({ TELEMETRY_OTLP_ENDPOINT: collector.endpoint }, (work) =>
    pending.push(work),
  );
  let time = 1700000000000;
  installRuntimeClock({ now: () => time, toPlatform: (t) => t, fromPlatform: (t) => t });
  onTestFinished(() => {
    finish.resolve();
    collector.close();
    installRuntimeClock(undefined);
    installEngineTelemetry({}, () => {});
  });

  // Same act samples as alerts.test.yml. The clock advances inside actual owner counters.
  const samples = [
    ["committed", "done", 100, 0],
    ["refused", "refused", 100, 0],
    ["pending", "failed", 11000, 10000],
    ["failed", "failed", 12000, 0],
    ["committed", "done", 13000, 11000],
  ] as const;
  for (const [status, , elapsed, model] of samples) {
    await withPlayMetrics(async () => {
      identifyPlayTool("play_act", {
        name: "PrivateName",
        words: "SecretWords",
        token: "SecretToken",
      });
      playWorld("yard");
      const reply = await measuredOwner(true, async () => {
        time += elapsed - model;
        if (model)
          await playWait("modelMs", async () => {
            await playWait("modelMs", async () => {
              time += model;
            });
          });
        return { content: [], structuredContent: { outcome: { status, reason: "SecretWords" } } };
      });
      includeOwnerMetrics(reply);
      playAnswer(reply);
      return Response.json(reply.structuredContent);
    }, observePlay);
    time += 60000 - elapsed;
  }
  for (const [tool, args] of [
    ["play_start", {}],
    ["play_look", {}],
    ["play_act", { action: { kind: "talk" } }],
    ["play_look", { turnMedia: "painting" }],
    ["play_look", { turnMedia: "radio" }],
  ] as const) {
    await withPlayMetrics(async () => {
      identifyPlayTool(tool, args);
      playWorld("town");
      playAnswer({
        content: [],
        structuredContent: { outcome: { status: "refused", code: "place_overloaded" } },
      });
      return Response.json({});
    }, observePlay);
  }
  expect(pending).toHaveLength(10);
  finish.resolve();
  await Promise.all(pending);
  expect(collector.calls).toHaveLength(10);
  const town = collector.calls.filter((c) => c.labels["clockgrove.world.id"] === "town");
  expect(town.map((c) => c.labels["clockgrove.play.kind"]).sort()).toEqual([
    "look",
    "picture",
    "sound",
    "start",
    "talk",
  ]);
  expect(town.every((c) => c.labels["clockgrove.play.outcome"] === "held")).toBe(true);
  const rows = collector.calls
    .filter((c) => c.labels["clockgrove.world.id"] === "yard")
    .map(({ labels, count, body }) => {
      expect(body).not.toMatch(/PrivateName|SecretWords|SecretToken/u);
      const metrics = JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics;
      const points = Object.fromEntries(metrics.map((m: { name: string }) => [m.name, m]));
      const ms = (name: string) =>
        points["clockgrove.play." + name].histogram.dataPoints[0].sum * 1000;
      expect(points["clockgrove.play.calls.event"].gauge.dataPoints[0].asInt).toBe("1");
      const duration = points["clockgrove.play.duration.ms.event"].gauge.dataPoints[0];
      return {
        labels,
        count,
        elapsed: duration.asDouble,
        total: ms("duration"),
        world: ms("world.duration"),
        model: ms("model.duration"),
      };
    });
  expect(
    rows.sort(
      (a, b) =>
        a.elapsed - b.elapsed ||
        a.labels["clockgrove.play.outcome"]!.localeCompare(b.labels["clockgrove.play.outcome"]!),
    ),
  ).toEqual(
    samples.map(([, outcome, elapsed, model]) => ({
      labels: {
        "clockgrove.world.id": "yard",
        "clockgrove.play.kind": "act",
        "clockgrove.play.outcome": outcome,
      },
      count: "1",
      elapsed,
      total: elapsed,
      world: elapsed - model,
      model,
    })),
  );
});
