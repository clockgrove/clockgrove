// test-tier: 1
// test-seconds: 20
// test-claim: Author recordings reach the turn mixer and deployed ambience and memories without sound generation.
// test-reason: Runs a lighthouse world, local R2 and real media commands.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.

import { createRequire } from "node:module";
import { expect, it, onTestFinished } from "vitest";
import { deployedFactory, localFactory } from "../../../infra/media-factory.js";
// @ts-expect-error -- the deploy runs directly in Node.
import { factoryDeployment } from "../../../scripts/ci/media-factory-deploy.mjs";
import { runtimeLogs } from "../../../scripts/database/test-context.mjs";
// @ts-expect-error -- repository-local command fixture.
import { ambience } from "../../media-factory/test/fixture.mjs";
import { RADIO, tone } from "../../media-factory/test/radio-fixtures.js";
import { localMedia } from "../local/media.js";
import { mediaSlot } from "../src/media-container.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";
import { collectRadio } from "./whole-turn.js";

const set = { "quiet-hut": "hut.wav", "wick-flare": "wick.wav", "memory.knocking": "hut.wav" };
const files = {
  ...ambience.files,
  "hut.wav": Buffer.from(tone(2, 300)).toString("base64"),
  "wick.wav": Buffer.from(tone(1, 700)).toString("base64"),
};

it("plays author recordings for a lighthouse turn and bills only checked speech", async () => {
  const { factory, mixes, results } = recordedFactory({
    radio: {
      ...RADIO,
      places: { "Lighthouse hall": { ambience: "quiet-hut" } },
      acts: { light: { "beacon.lamp": "wick-flare" } },
    },
  });
  const mediaFactory = (await localFactory(
    JSON.stringify({ ...factory.mediaFactory, set, files }),
    crypto.randomUUID(),
  ))!;
  await lighthouseWorld(
    "",
    async ({ tool, last }) => {
      const { token } = await tool("play_join", {});
      const lit = await tool("play_act", {
        token,
        action: { kind: "light", target: "beacon.lamp" },
        turnMedia: "radio",
        presents: "sound",
      });
      expect(lit.outcome.status).toBe("committed");
      await collectRadio(tool, token, lit.clip);
      expect(last.carried).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });
      const result = results[0]!;
      expect(result.transcript.map((line: Body) => line.name)).toEqual(
        expect.arrayContaining(["Lighthouse hall: quiet hut.", "wick flare."]),
      );
      const speech = mixes.filter((part) => part.role === "speech");
      // The recorded provider charges 1000 for a spoken line and 200 for its check.
      expect(result.spentMicrousd).toBe(speech.length * 1200);
    },
    { holdMediaTime: true, factory: { ...factory, mediaFactory }, effects: true },
  );
});

async function hear(fetch: (request: Request) => Promise<Response>, input: object, name: string) {
  const reply = await fetch(
    new Request("https://factory/sound", { method: "POST", body: JSON.stringify(input) + "\n" }),
  );
  expect(reply.status).toBe(200);
  const frame = Buffer.from(await reply.arrayBuffer());
  const header = JSON.parse(frame.toString("utf8", 0, frame.indexOf(10)));
  expect(header).toMatchObject({ silent: false, spentMicrousd: 0, transcript: [{ name }] });
  expect(header.madeBy).toBeUndefined();
  expect(frame.length).toBeGreaterThan(frame.indexOf(10) + 1);
}

it("loads deployed recordings by the digest of look, set and files", async () => {
  const look = {
    ...ambience.look,
    radio: { ...RADIO, places: { "Long cave": { ambience: "quiet-hut" } } },
  };
  const deploy = (mapping: typeof set) =>
    factoryDeployment(
      { mediaFactory: deployedFactory.parse({ maxInstances: 1, look, files, set: mapping }) },
      {},
      {},
    );
  const { assets, settings } = await deploy(set);
  expect((await deploy({ ...set, "quiet-hut": "wick.wav" })).plan.digest).not.toBe(settings.digest);
  expect(settings).not.toHaveProperty("set");
  const require = createRequire(import.meta.url);
  const { Miniflare, convertV4MiniflareOptions } = createRequire(
    require.resolve("wrangler/package.json"),
  )("miniflare");
  const world = new Miniflare(
    convertV4MiniflareOptions({
      name: "sound-set",
      modules: true,
      script: "export default {}",
      r2Buckets: ["ASSETS_BUCKET"],
      cf: false,
      ...runtimeLogs(),
    }),
  );
  onTestFinished(() => world.dispose());
  const bucket = await world.getR2Bucket("ASSETS_BUCKET");
  await bucket.put("factory/" + settings.digest + ".json", assets);
  const command = localMedia();
  const fetch = mediaSlot(
    {
      retain() {},
      container: {
        running: false,
        start() {
          this.running = true;
        },
        async destroy() {
          this.running = false;
        },
        async setInactivityTimeout() {},
        getTcpPort: () => ({
          fetch: async (url, init) =>
            url.endsWith("/ready") ? new Response() : command(new Request(url, init)),
        }),
      },
    },
    undefined,
    () => {
      throw new Error("Unexpected paid job");
    },
    bucket,
  );
  await hear(
    fetch,
    { kind: "ambience", answer: ambience.answer, digest: settings.digest },
    "Long cave: quiet hut.",
  );
  await hear(
    fetch,
    {
      kind: "memory",
      digest: settings.digest,
      memory: {
        witness: "Ada",
        lengthMs: 2000,
        sounds: [{ at: 0, effect: "knocking", distance: 1, bearing: "west", lengthMs: 2000 }],
      },
    },
    "Ada’s memory of knocking, faintly, from west.",
  );
});

it("uses ready sounds when the world omits set", async () => {
  const settings = await localFactory(
    JSON.stringify({ look: ambience.look, files: ambience.files }),
    undefined,
  );
  await hear(
    localMedia(),
    { ...settings, kind: "ambience", answer: ambience.answer },
    "Long cave: wind.",
  );
});

it("rejects missing recordings by filename at planning and startup", async () => {
  const missing = { set, files: { "hut.wav": files["hut.wav"] } };
  expect(() => deployedFactory.parse({ maxInstances: 1, ...missing })).toThrow("wick.wav");
  await expect(localFactory(JSON.stringify(missing), undefined)).rejects.toThrow("wick.wav");
});
