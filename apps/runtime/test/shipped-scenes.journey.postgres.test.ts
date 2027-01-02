// test-tier: 1
// test-seconds: 45
// test-claim: A grant-checked turn serves the selected author image including a personal find, without a charge, and paints a missing image.
// test-reason: Run local and deployed manifest selections in workerd with PostgreSQL and replay the pack golden.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { PAINTING_RECIPE, type PaintingScene, paintingKey } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { pictureSettings } from "../../../infra/media-factory.js";
// @ts-expect-error -- installed command sources are JavaScript.
import * as files from "../../../packages/world-toolchain/src/shipped-scenes.mjs";
// @ts-expect-error -- deploy runs directly in Node.
import * as deploy from "../../../scripts/ci/media-factory-deploy.mjs";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { art, recordedFactory } from "./recorded-factory.js";

const root = resolve(import.meta.dirname, "../../..");
const painter = "openai/gpt-image-2.6-sunburst";
const { pictureLookDigest } = pictureSettings();
const hall: PaintingScene = {
  captionedLight: true,
  place: "Lighthouse hall",
  light: "ambient",
  states: ["It is day. The light is bright."],
  ways: ["east", "north"],
  things: [
    { name: "Lamp", piece: "thing" },
    { name: "Larder", states: ["There is some left."], piece: "thing" },
  ],
  people: [
    { name: "Keeper", kind: "inhabitant" },
    { name: "Pilot", kind: "inhabitant" },
  ],
};
const found: PaintingScene = {
  ...hall,
  things: [{ name: "Cistern", states: ["There is some left."], piece: "thing" }, ...hall.things],
};
const original = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const replacement = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function save(
  pack: string,
  scene: PaintingScene,
  bytes = original,
  model = painter,
  recipe = PAINTING_RECIPE,
) {
  const key = await paintingKey(scene, pictureLookDigest, model, recipe);
  await files.savePainting(
    join(pack, "picture/scenes"),
    key,
    {
      scene,
      recipe,
      pictureLookDigest,
      painter: model,
      reader: "reader",
      spentMicrousd: 3000,
      type: "image/png",
      alt: "The lighthouse",
    },
    bytes,
  );
  return key;
}

it("checks local pairs and serves only matching scenes from the selected release", async () => {
  const { factory, inputs } = recordedFactory();
  const { sound, speech, check } = factory.mediaFactory.paid.making;
  const paid = { ...factory.mediaFactory.paid, making: { sound, speech, check } };
  const bucket = "lighthouse-scene-assets";
  const objects = new Map<string, Buffer>();
  const plans: Body[] = [];
  for (const version of ["local", "new", "rollback"]) {
    await lighthouseWorld(
      "",
      async ({ post, tool, sql, live }) => {
        const { token } = await tool("play_join", {});
        const ask = async (turnMedia = "painting") => {
          const response = await post(
            "/v1/runtime/visitors/turn",
            { scope: { version: 1, ...live.scope }, turnMedia, presents: "pictures" },
            token,
          );
          expect(response.status).toBe(200);
          return (await response.json()) as Body;
        };
        const counts = () =>
          sql(
            "SELECT (SELECT count(*) FROM clockgrove.media_shelf),(SELECT count(*) FROM clockgrove.world_media),(SELECT count(*) FROM clockgrove.turn_choices),(SELECT coalesce(sum(charged_microusd),0) FROM clockgrove.rerun_budgets WHERE purpose='media')",
          );
        const image = (bytes: Buffer) => ({
          type: "image",
          mimeType: "image/png",
          data: bytes.toString("base64"),
        });
        // The join notes what the player saw for a later picture, after its answer.
        const before = "0|0|1|0";
        await expect.poll(counts).toBe(before);
        const first = await ask();
        expect(first.content).toContainEqual(image(version === "new" ? replacement : original));
        expect(first.content.at(-1)).toMatchObject({
          type: "text",
          text: expect.stringContaining("You carry: nothing."),
          _meta: { facts: { carried: [], changes: [] } },
        });
        expect((await ask("pictures")).content).toEqual(first.content);
        expect(await counts()).toBe(before);
        expect(
          await sql("SELECT microusd FROM clockgrove.media_counters WHERE outcome='shipped'"),
        ).toBe("6000");
        expect(JSON.stringify(first)).not.toMatch(/spentMicrousd|savedMicrousd|make_reason/);
        const touched = await tool("play_act", { token, action: { kind: "touch" } });
        expect(touched.look.things.map((thing: Body) => thing.name)).toContain("Cistern");
        const prior = await counts();
        if (version === "new") {
          expect((await ask()).content).not.toContainEqual(
            expect.objectContaining({ type: "image" }),
          );
        } else {
          expect((await ask()).content).toContainEqual(image(replacement));
          expect(await counts()).toBe(prior);
        }
        if (version === "local") {
          expect(inputs).toHaveLength(0);
          return;
        }
        await tool("play_join", { name: "Another" });
        expect((await ask()).content).not.toContainEqual(
          expect.objectContaining({ type: "image" }),
        );
      },
      {
        uploads: false,
        ...(version === "local" && {
          factory: { ...factory, mediaFactory: { paid } },
        }),
        paintings: async (pack) => {
          if (version === "local") {
            const custom = await save(pack, hall, original, "studio/ink");
            const findKey = await save(pack, found, replacement);
            const local = await files.sceneAssets(await files.sceneInputs(pack, { paid }));
            // Changing the live painter should still serve the same two verified images.
            const mixed = await files.sceneAssets(
              await files.sceneInputs(pack, { paid: factory.mediaFactory.paid }, false, true),
            );
            expect(mixed).toEqual(local);
            const audio = await deploy.planFactory(
              { mediaFactory: { paid, maxInstances: 1 } },
              {
                secrets: [{ name: "VERCEL_AI_GATEWAY_API_KEY", consumer: "runtime/model-gateway" }],
              },
              { VERCEL_AI_GATEWAY_API_KEY: crypto.randomUUID() },
              root,
              pack,
            );
            expect(audio.plan.reports).toEqual([
              "Lighthouse hall " + findKey + " no longer in the pack's list",
            ]);
            expect(audio.settings.shipped).toBeDefined();
            expect(local.settings.shipped).toBeDefined();
            const key = await save(pack, hall);
            const file = join(pack, "picture/scenes", key + ".png");
            await writeFile(file, "damaged");
            const plan = () => deploy.planFactory({}, {}, {}, root, pack);
            await expect(plan()).rejects.toThrow(key + ": image digest mismatch");
            await expect(
              promisify(execFile)(process.execPath, [
                join(root, "scripts/dev-world.mjs"),
                "--pack",
                pack,
                "--ephemeral",
              ]),
            ).rejects.toMatchObject({
              stderr: expect.stringContaining(key + ": image digest mismatch"),
            });
            await writeFile(file, original);
            const old = await save(pack, hall, original, "older");
            const recipe = await save(pack, hall, original, painter, PAINTING_RECIPE + 1);
            const gone = await Promise.all(
              [
                { ways: ["east"] },
                { things: [] },
                { light: "illuminated" as const },
                { people: [] },
              ].map((change) => save(pack, { ...hall, ...change })),
            );
            const stale = await deploy.planFactory(
              {
                mediaFactory: {
                  look: { ...factory.mediaFactory.look, style: "Watercolour" },
                  files: factory.mediaFactory.files,
                },
              },
              {},
              {},
              root,
              pack,
            );
            expect(stale.plan.reports).toContain("Lighthouse hall " + key + " out of date");
            const goldens = join(pack, "playtest-goldens");
            await mkdir(goldens);
            const text = "Count the tiles.";
            await writeFile(
              join(pack, "playtest-rulings.json"),
              JSON.stringify({ [text]: { kind: "none" } }),
            );
            await writeFile(
              join(goldens, "find.json"),
              JSON.stringify({
                steps: [
                  {
                    player: 1,
                    seated: 1,
                    town: true,
                    action: { kind: "words", text },
                    status: "refused",
                    outcome: "no-effect",
                    state: { place: hall.place, carried: [], score: null },
                  },
                  {
                    player: 1,
                    seated: 1,
                    town: true,
                    action: { kind: "touch" },
                    outcome: "playing",
                    state: { place: hall.place, carried: [], score: null },
                  },
                ],
              }),
            );
            for (const bytes of [original, replacement]) {
              if (bytes === replacement) {
                await rm(goldens, { recursive: true });
                gone.push(findKey);
              }
              await save(pack, hall, bytes);
              const deployment = await plan();
              expect(deployment.plan.reports.sort()).toEqual(
                [
                  ...[custom, old, recipe].map((k) => "Lighthouse hall " + k + " out of date"),
                  ...gone.map((k) => "Lighthouse hall " + k + " no longer in the pack's list"),
                ].sort(),
              );
              const worker = {
                migrations: [],
                durable_objects: { bindings: [] },
                vars: { WORLD_MEDIA: "" },
              };
              deploy.bindFactory(
                worker,
                deployment,
                "registry.cloudflare.com/account/world-media:content",
              );
              plans.push(JSON.parse(worker.vars.WORLD_MEDIA));
              await deploy.publishFactoryAssets(
                deployment,
                async (_name: string, _bin: string, args: string[]) => {
                  expect(args[3]!.startsWith(bucket + "/")).toBe(true);
                  const name = args[3]!.slice(bucket.length + 1);
                  const data = await readFile(args[5]!);
                  expect(name.replace(/\.json$/u, "")).toBe(
                    "scenes/" + createHash("sha256").update(data).digest("hex"),
                  );
                  objects.set(name, data);
                },
                "wrangler",
                bucket,
                pack,
              );
            }
            expect(objects.size).toBe(4);
            return local;
          }
          return {
            settings: plans[version === "new" ? 1 : 0],
            objects: Array.from(objects, ([key, bytes]) => ({ key, bytes })),
          };
        },
      },
    );
  }
});

it("paints a manifest match missing from storage and counts the miss", async () => {
  const { factory } = recordedFactory({
    readings: [
      art.readings.board,
      JSON.stringify({
        light: "daylight",
        pieces: [
          {
            kind: "place",
            words: "Lighthouse hall",
            states: ["It is day. The light is bright."],
          },
          { kind: "way", words: "north" },
          { kind: "way", words: "east" },
          { kind: "person", words: "Keeper" },
          { kind: "person", words: "Pilot" },
          { kind: "thing", words: "Lamp" },
          { kind: "thing", words: "Larder", states: ["There is some left."] },
        ],
      }),
    ],
  });
  await lighthouseWorld(
    "",
    async ({ tool, post, live, sql }) => {
      const { token } = await tool("play_join", {});
      const response = await post(
        "/v1/runtime/visitors/turn",
        { scope: { version: 1, ...live.scope }, turnMedia: "painting", presents: "pictures" },
        token,
      );
      expect(response.status).toBe(200);
      expect(await sql("SELECT total FROM clockgrove.media_counters WHERE outcome='missing'")).toBe(
        "1",
      );
      await expect
        .poll(() => sql("SELECT count(*) FROM clockgrove.media_shelf WHERE state='kept'"))
        .toBe("1");
    },
    {
      uploads: false,
      factory: { ...factory, mediaFactory: { paid: factory.mediaFactory.paid } },
      paintings: async (pack) => {
        await save(pack, hall);
        const local = await files.sceneAssets(await files.sceneInputs(pack));
        return {
          ...local,
          objects: local.objects.filter(({ key }: { key: string }) => key.endsWith(".json")),
        };
      },
    },
  );
});
