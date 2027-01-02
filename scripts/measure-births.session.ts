import { inject, it } from "vitest";
import { openTown, packBirth, start } from "../apps/runtime/test/kept-world-fixture.js";
import {
  type DatabaseFixture,
  holdCluster,
  testWorld,
  truthOf,
  withClient,
} from "../apps/runtime/test/world-fixture.js";
import { expireIdleWorlds, type PostgreSqlClient } from "../packages/persistence/src/index.js";
import { applyMigrations } from "./database/lib.mjs";

const { births, pack: name } = inject("measured" as never) as {
  births: number;
  pack: string;
};

it("measures births", async () => {
  const cluster = await holdCluster(async (opened: DatabaseFixture) => {
    const { tools, environment } = opened as DatabaseFixture & { tools: never };
    await applyMigrations(tools, environment);
    await openTown(opened, births + 1);
  });
  try {
    const truth = truthOf(cluster.fixture);
    const bytes = async () => Number(await truth("SELECT pg_database_size(current_database())"));
    const pack = packBirth(await testWorld(name));
    const report = await withClient(cluster.fixture.environment, async (client) => {
      let trips = 0;
      const counted: PostgreSqlClient = {
        query: (text, values) => {
          trips += 1;
          return client.query(text, values);
        },
      };
      // The first birth stores the pack; the measured ones share it.
      await start(counted, pack, "first");
      const [firstTrips, empty] = [trips, await bytes()];
      trips = 0;
      const times: number[] = [];
      const began = performance.now();
      for (let index = 0; index < births; index += 1) {
        const from = performance.now();
        await start(counted, pack, `birth-${index}`);
        times.push(performance.now() - from);
      }
      const seconds = (performance.now() - began) / 1000;
      const grown = (await bytes()) - empty;
      times.sort((left, right) => left - right);
      const at = (share: number) =>
        Number(times[Math.min(births - 1, Math.floor(births * share))]!.toFixed(1));
      await truth("UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '9 years'");
      const expiring = performance.now();
      const expired = await expireIdleWorlds(client, 20);
      return {
        pack: name,
        births,
        firstBirthRoundTrips: firstTrips,
        roundTripsEach: trips / births,
        medianMs: at(0.5),
        p95Ms: at(0.95),
        bytesEach: Math.round(grown / births),
        totalSeconds: Number(seconds.toFixed(1)),
        totalBytes: grown,
        expired,
        expiredInMs: Math.round(performance.now() - expiring),
      };
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await cluster.close();
  }
});
