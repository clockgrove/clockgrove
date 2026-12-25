// test-tier: 1
// test-seconds: 8.7
// test-claim: The test owner's journey: a short-lived shared-key token reaches the fixture world
//   through the client SDK and is refused once it expires
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { FIXTURE_PACK, fixtureWorldScope } from "../local/world-pack.js";
import { ownerJourney } from "./owner-journey.js";

it("reaches a local fixture world as its test owner, and is refused once the token expires", async () => {
  const issuer = {
    issuer: "https://fixture-test-issuer.example",
    audience: "clockgrove-local-fixture",
  };
  const subject = "fixture-test-owner";
  const key = randomBytes(32).toString("base64url");
  let stopWorld = () => {};
  const stop = new Promise<void>((resolve) => {
    stopWorld = resolve;
  });
  let readyWorld: (line: LocalWorldReady) => void = () => {};
  const ready = new Promise<LocalWorldReady>((resolve) => {
    readyWorld = resolve;
  });
  const runtimeLog: string[] = [];
  const running = runLocalWorld(
    {
      pack: FIXTURE_PACK,
      port: 0,
      sessionMs: 5 * 60_000,
      testOwner: { issuer, subject, key },
      onRuntimeLog: (message) => runtimeLog.push(message),
    },
    readyWorld,
    stop,
  );
  try {
    const line = await Promise.race([
      ready,
      running.then(() => {
        throw new Error("the local world stopped before it was ready");
      }),
    ]);
    expect(line.scope.worldId).toBe((await fixtureWorldScope()).worldId);
    const correlationId = await ownerJourney({
      origin: line.origin,
      issuer,
      subject,
      keys: JSON.stringify({ [issuer.issuer]: key }),
      scope: line.scope,
      lifetimeSeconds: 3,
    });
    // The runtime answered under the correlation ID the client sent, not one of its own.
    expect(
      runtimeLog.filter(
        (message) =>
          message.includes("scene_observation_answered") && message.includes(correlationId),
      ),
    ).toHaveLength(1);
  } finally {
    stopWorld();
    await running;
  }
}, 240_000);
