// test-tier: 0
// test-seconds: 0
// test-claim: Named random streams match fixed upstream goldens and each name derives independently
//   of the selected set

import { describe, expect, it } from "vitest";
import {
  advanceNamedRandomStream,
  drawNamedRandomStream,
  initializeNamedRandomStreams,
} from "../src/index.js";
import {
  goldenInitialBytes,
  goldenInitialHash,
  installationSeed,
  randomRuntimeEvidence,
  streamNames,
} from "./random-streams.scenario.js";

describe("versioned production named random streams", () => {
  it("matches fixed upstream goldens, canonical bytes/hash, continuation and rejection controls", async () => {
    const evidence = await randomRuntimeEvidence();
    expect(evidence.initialBytes).toBe(goldenInitialBytes);
    expect(evidence.hash).toBe(goldenInitialHash);
    expect(evidence.independence).toHaveLength(2);
    expect(evidence.rejections.state.every(Boolean)).toBe(true);
    expect(evidence.rejections.encoding.every(Boolean)).toBe(true);
  });

  it("advances a stream as that many draws would, leaving the others", () => {
    let drawn = initializeNamedRandomStreams(installationSeed, streamNames);
    for (let n = 0; n < 7; n++) drawn = drawNamedRandomStream(drawn, "weather").randomState;
    const initial = initializeNamedRandomStreams(installationSeed, streamNames);
    expect(advanceNamedRandomStream(initial, "weather", 7)).toEqual(drawn);
    expect(advanceNamedRandomStream(initial, "weather", 0)).toEqual(initial);
    for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() => advanceNamedRandomStream(initial, "weather", count)).toThrow(TypeError);
    expect(() => advanceNamedRandomStream(initial, "missing", 1)).toThrow(TypeError);
  });

  it("derives each name independently of the selected set", () => {
    const all = initializeNamedRandomStreams(installationSeed, streamNames);
    expect(initializeNamedRandomStreams(installationSeed, ["weather"]).weather).toEqual(
      all.weather,
    );
  });
});
