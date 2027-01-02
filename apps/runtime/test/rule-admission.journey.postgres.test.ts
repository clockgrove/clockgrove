// test-tier: 1
// test-reason: Native place owner with delayed PostgreSQL
// test-seconds: 20
// test-claim: An act steps during a rule save and is written next at any depth of a chain.
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/rule-admission.journey.postgres.test.ts";

it("admits an act during a rule save with PostgreSQL 20 ms away", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture");
  await withNativeWorldOwner(
    async (owner) => {
      const scene = async (path: string, suffix = "") =>
        (await owner.request(`/scene/${path}?${new URLSearchParams(owner.scope)}${suffix}`, null))
          .body;
      const weather = (key: string, rainIntensity: number) =>
        owner.submit({
          ...advanceCommand(owner.world, key, 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity },
        });
      // The fixture alternates 3000 and 4000 to depth four. Hold one write each
      // time, counting the triggering act as the first write to skip.

      for (const depth of [1, 2, 3, 4]) {
        await scene("place-memory");
        await scene("place-hold", `&skip=${depth}`);
        const player = `player-${depth}`;
        const held = () => scene("place-held");
        const poll = () => expect.poll(held, { timeout: 30_000, interval: 50 });
        let answer;
        try {
          expect((await weather(`rise-${depth}`, 3000)).status).toBe(200);
          await poll().toMatchObject({ held: true, depth: 1, active: null });

          answer = weather(player, 100);
          await poll().toMatchObject({ held: true, depth: 2, active: null });
        } finally {
          await scene("place-hold");
        }

        expect((await answer).status).toBe(200);
        expect(await scene("rule-passes")).toEqual({ settled: true });
        const { batches } = (await scene("place-memory")) as { batches: string[][] };
        expect(batches[depth]).toEqual([expect.stringMatching(/^trusted:rule:/)]);
        expect(batches[depth + 1]).toEqual([player]);
      }
    },
    { ruleExecution: "on", databaseDelay: { delayMs: 20 } },
  );
}, 120_000);
