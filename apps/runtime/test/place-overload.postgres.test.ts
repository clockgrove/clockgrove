// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: An owner with more due work than it can run slows its place's time by itself, does or refuses each act with a time to retry, drops none, and shows its owner how often and how long
import { decodeCanonicalNode, type RuntimeMetricPoint } from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import type { RuntimeStateView } from "../src/inspector.js";
import { advanceCommand, commandCounts } from "./world-fixture.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/place-overload.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "owns the native process and PostgreSQL",
  () => runNativeWorldOwnerProcess(FILE),
  210_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "slows by itself when overloaded, does or refuses every act, and at the slowest speed says when to retry",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const { world, sql, scope } = owner;
      const send = (key: string, type: string, payload: unknown) => {
        const command: CommandEnvelope<string, unknown> = {
          ...advanceCommand(world, key, 0n, null),
          type,
          payload,
        };
        return owner.submit(command);
      };
      // A thousand due steps a second at the world's speed: more than any owner can run.
      const allow = (key: string, slowestSpeedPercent: number) =>
        send(key, "SetClockPolicy", {
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond: 60_000,
          catchUpCapMs: 86_400_000n,
          slowestSpeedPercent,
        });
      const rain = (key: string) =>
        send(key, "world.weather.set", { schemaVersion: 2, rainIntensity: 5000 });
      await sql(
        "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-inspect')",
      );
      const clock = async () => {
        const { body } = await owner.request("/v1/runtime/runtime-state", {
          schemaVersion: 1,
          ...scope,
        });
        return (decodeCanonicalNode(canonicalResponse(body)) as RuntimeStateView).clock.value;
      };

      // Nobody acts, and it slows.
      expect((await allow("half", 50)).status).toBe(200);
      expect((await send("resume", "ResumeWorld", { schemaVersion: 1 })).status).toBe(200);
      await expect
        .poll(async () => (await clock()).placeSpeedPercent, { timeout: 30_000 })
        .toBe(50);
      expect(await clock()).toMatchObject({ slowestSpeedPercent: 50, slowed: { times: 1n } });

      // Policy, resume and the alarm's speed change each led a clock batch.
      const points = (await owner.request("/owner-metrics", { scope }))
        .body as RuntimeMetricPoint[];
      for (const metric of ["journal_latency_ms", "lock_wait_ms", "command_events_written"])
        expect(
          points.filter(({ name, label }) => name === metric && label === "clock"),
          metric,
        ).toHaveLength(3);

      // At the slowest speed every act sent is done, or refused with nothing run and a time to retry.
      const answers = new Map<string, Awaited<ReturnType<typeof rain>>>();
      await expect
        .poll(
          async () => {
            const key = `act-${answers.size}`;
            const answer = await rain(key);
            answers.set(key, answer);
            return (answer.body as { error?: string }).error;
          },
          { timeout: 30_000 },
        )
        .toBe("place_overloaded");
      const [refused, answer] = [...answers].at(-1)!;
      expect(answer).toEqual({
        status: 503,
        body: { error: "place_overloaded", retryAfterSeconds: expect.any(Number) },
      });
      const { retryAfterSeconds } = answer.body as { retryAfterSeconds: number };
      expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(retryAfterSeconds).toBeLessThanOrEqual(30);
      expect(await commandCounts(sql, refused)).toBe("0|0|0");

      // Its owner lets time run slower, and the same act is then done, once.
      expect((await allow("hundredth", 1)).status).toBe(200);
      await expect.poll(async () => (await rain(refused)).status, { timeout: 30_000 }).toBe(200);
      for (const key of answers.keys()) {
        expect((await rain(key)).status).toBe(200);
        expect(await commandCounts(sql, key)).toMatch(/^1\|1\|/);
      }
      const { placeSpeedPercent, slowed } = await clock();
      expect(placeSpeedPercent).toBeLessThan(50);
      expect(slowed).toMatchObject({ times: 1n, since: expect.any(BigInt) });
      expect(slowed.wallMs).toBeGreaterThan(0n);
    });
  },
  120_000,
);
