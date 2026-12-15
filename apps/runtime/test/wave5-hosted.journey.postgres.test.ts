import { expect, it } from "vitest";
import { FIXTURE_PACK } from "../local/hosted-fixture.js";
import { probeWave5 } from "../local/wave5.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

it("resumes the fixture scene and verifies a private conversation without certifying hosted eviction", async () => {
  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const running = runLocalWorld(
    { pack: FIXTURE_PACK, port: 0, sessionMs: 5 * 60_000 },
    ready.resolve,
    stop.promise,
  );
  try {
    const line = await Promise.race([
      ready.promise,
      running.then(() => {
        throw new Error("local world stopped");
      }),
    ]);
    const probe = {
      origin: line.origin,
      scope: line.scope,
      token: line.owner.credential,
      hosted: false,
    };
    const start = await probeWave5({ ...probe, phase: "start" });
    expect(start.hibernation).toBe("hosted only");
    const finish = await probeWave5({ ...probe, phase: "finish", priorRevision: start.revision });
    expect(finish).toEqual({
      revision: start.revision,
      hibernation: "hosted only",
      conversation: "passed",
    });
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);
