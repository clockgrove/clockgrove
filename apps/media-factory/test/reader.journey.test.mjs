// test-tier: 0
// test-seconds: 1
// test-claim: The paid guide funds both painting reads and settings enforce Assetgrove's reservation.
import { readFileSync } from "node:fs";
import { readPicture } from "@clockgrove/assetgrove-make";
import { expect, test } from "vitest";
import { deployedFactory, localFactory } from "../../../infra/media-factory.ts";
import { factBoard, readRequest } from "../src/picture/paint.ts";
import { readMaking } from "../src/settings.ts";

const guide = readFileSync(new URL("../../../docs/protocols/settings.md", import.meta.url), "utf8");
const example = JSON.parse(guide.split("```json\n")[1].split("```")[0]);
const { making, limitMicrousd } = example.paid;

// Both painting.ts reads use readRequest with one image. Stop at submission, after
// Assetgrove's real gateway forecast (injecting a provider would bypass it).
async function reserve(maxMicrousd) {
  const maxCostUsd = maxMicrousd / 1e6;
  let submitted = false;
  const result = await readPicture(
    {
      ...readRequest(await factBoard()),
      painter: making.painter.model,
      route: { gateway: "vercel", model: "google/gemini-3-flash", maxCostUsd },
    },
    {
      apiKey: "offline",
      signal: new AbortController().signal,
      now: () => new Date(),
      capUsd: maxCostUsd,
      fetch: async (_, init) => {
        submitted = init.method === "POST";
        throw new Error("stop at submission");
      },
    },
  );
  if (!submitted) expect(result).toEqual({ ok: false, error: "cap", costUsd: 0 });
  return submitted;
}

test("the documented reader can qualify and check a painting", async () => {
  const config = readMaking(JSON.stringify(deployedFactory.parse(example).paid.making));
  expect(config.reader.model).toBe("google/gemini-3-flash");
  expect(await reserve(config.reader.maxCostMicrousd)).toBe(true);
});

test("the settings reader refuses one below the least painting reservation and names it", async () => {
  expect(await reserve(13_388)).toBe(false);
  expect(await reserve(13_389)).toBe(true);
  const routes = (maxMicrousd) => ({ ...making, reader: { maxMicrousd } });
  const paid = (cap) => ({ ...example.paid, making: routes(cap) });
  expect(() => readMaking(JSON.stringify(routes(13_388)))).toThrow(/reader.*maxMicrousd.*13389/);
  expect(readMaking(JSON.stringify(routes(13_389))).reader.maxCostMicrousd).toBe(13_389);
  expect(() => localFactory(JSON.stringify({ paid: paid(13_388) }), "offline")).toThrow(
    /reader.*maxMicrousd.*13389/,
  );
  expect(deployedFactory.parse({ ...example, paid: paid(13_389) }).paid).toEqual(paid(13_389));
});

test("the job limit covers qualification, painting and a check", () => {
  expect(limitMicrousd).toBeGreaterThanOrEqual(
    making.painter.maxMicrousd + 2 * making.reader.maxMicrousd,
  );
});
