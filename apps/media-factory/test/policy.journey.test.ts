// test-tier: 0
// test-seconds: 1.5
// test-claim: Sexual content, bank cards, ID papers and readable personal text are refused in every mode, a child passes invited and is refused open, faces and plates are blurred only in an open world, and no option skips the checks.
import { REFUSAL_REASONS, type RefusalCategory } from "@clockgrove/media-factory/refusals.js";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { smallPhoto } from "./recorded.js";
import { recordedDeps, runCheck } from "./recorded-checks.js";

const refused = (category: RefusalCategory) => ({
  error: "media-refused",
  category,
  reason: REFUSAL_REASONS[category],
});
// Scenario → expected outcome in an invited game, then in an open world.
const TABLE: readonly [string, string, string][] = [
  ["clear", "passed", "passed"],
  ["sexual-content", "sexual-content", "sexual-content"],
  ["bank-card", "bank-card", "bank-card"],
  ["id-document", "id-document", "id-document"],
  ["personal-text", "personal-text", "personal-text"],
  ["child", "passed", "child"],
  ["faces", "passed", "passed"],
];
let photo: Uint8Array;
beforeAll(async () => {
  photo = await smallPhoto();
});

/** Mean absolute channel difference inside the recorded face box (left/top 0.25, size 0.25). */
async function differenceInFace(a: Uint8Array, b: Uint8Array): Promise<number> {
  const [left, right] = await Promise.all(
    [a, b].map((bytes) => sharp(bytes).raw().toBuffer({ resolveWithObject: true })),
  );
  if (left === undefined || right === undefined) throw new Error("undecoded");
  const { width, height, channels } = left.info;
  let sum = 0;
  let count = 0;
  for (let y = Math.ceil(height * 0.25); y < Math.floor(height * 0.5); y += 1)
    for (let x = Math.ceil(width * 0.25); x < Math.floor(width * 0.5); x += 1)
      for (let c = 0; c < channels; c += 1) {
        const at = (y * width + x) * channels + c;
        sum += Math.abs((left.data[at] ?? 0) - (right.data[at] ?? 0));
        count += 1;
      }
  return sum / count;
}

describe("the factory's refusals hold in every world, and children, faces and plates follow the mode", () => {
  it("refuses, passes or blurs each recorded finding by the world's mode", async () => {
    const kept = new Map<string, Uint8Array>();
    for (const [scenario, invited, open] of TABLE) {
      const { deps } = await recordedDeps(scenario);
      for (const [mode, expected] of [
        ["invited", invited],
        ["open", open],
      ] as const) {
        const result = await runCheck(deps, "photo", mode, photo.slice());
        if (expected === "passed") {
          if (!("bytes" in result)) throw new Error(result.category);
          kept.set(`${scenario}/${mode}`, result.bytes);
        } else expect(result).toEqual(refused(expected as RefusalCategory));
      }
    }
    const clear = kept.get("clear/open");
    const unblurred = kept.get("faces/invited");
    const blurred = kept.get("faces/open");
    if (clear === undefined || unblurred === undefined || blurred === undefined)
      throw new Error("missing keeps");
    // Every kept copy's bytes are its own, so the pictures are compared by their pixels.
    const pixels = (bytes: Uint8Array) => sharp(bytes).raw().toBuffer();
    expect((await pixels(unblurred)).equals(await pixels(clear))).toBe(true);
    expect((await pixels(blurred)).equals(await pixels(clear))).toBe(false);
    expect(await differenceInFace(unblurred, blurred)).toBeGreaterThan(1);
    expect(await differenceInFace(unblurred, clear)).toBe(0);
  });

  it("takes no switch that turns off the refusals or the cleaning", async () => {
    const recorded = await recordedDeps("sexual-content");
    const result = await runCheck(
      {
        ...recorded.deps,
        // @ts-expect-error Checks have no bypass switch.
        skipChecks: true,
      },
      "photo",
      "invited",
      photo.slice(),
    );
    expect(result).toEqual(refused("sexual-content"));
    expect(recorded.calls).toEqual(["classifier"]);
  });

  it("refuses an open-world photo with a face or plate it can't place, and passes it when invited", async () => {
    const missing = Number.NaN;
    const cases = [
      // No size, a missing coordinate, or wholly outside the picture: refused when open.
      [{ left: 0, top: 0, width: 0, height: 0 }, "open", "check-failed"],
      [{ left: 0.2, top: missing, width: 0.1, height: 0.1 }, "open", "check-failed"],
      [{ left: 1.1, top: 0.2, width: 0.2, height: 0.2 }, "open", "check-failed"],
      [{ left: 0.2, top: -0.5, width: 0.2, height: 0.4 }, "open", "check-failed"],
      // Partly outside: cut to the picture and blurred.
      [{ left: -0.1, top: 0.9, width: 0.3, height: 0.3 }, "open", "passed"],
      [{ left: 0, top: 0, width: 0, height: 0 }, "invited", "passed"],
      [{ left: 1.1, top: 0.2, width: 0.2, height: 0.2 }, "invited", "passed"],
    ] as const;
    for (const [unlocated, mode, expected] of cases) {
      const recorded = await recordedDeps("clear", {
        classifier: {
          maxCostMicrousd: () => 0,
          classify: async () => ({
            findings: {
              sexualContent: false,
              bankCard: false,
              idDocument: false,
              child: false,
              violence: false,
              hateSymbol: false,
              faces: [],
              plates: [unlocated],
              text: [],
            },
            costMicrousd: 0,
          }),
        },
      });
      const answer = await runCheck(recorded.deps, "photo", mode, photo.slice());
      if (expected === "passed") expect(answer).toMatchObject({ status: "passed" });
      else expect(answer).toEqual(refused(expected));
    }
  });
});
