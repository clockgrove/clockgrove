// test-tier: 1
// test-seconds: 25
// test-claim: Paid deploy plans flag only unpainted newcomer and replay scenes without painting.
// test-reason: Replay a recorded turn through the local Worker and PostgreSQL.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { pictureSettings } from "../../infra/media-factory.ts";
import { PAINTING_RECIPE } from "../../packages/contracts/src/painting.ts";
import { readPackDirectory } from "../../packages/simulator/cli/pack-source.ts";
import {
  editVisitorPolicy,
  writePack,
} from "../../packages/simulator/test/fixtures/winnability.ts";
import { media } from "../../packages/world-toolchain/src/media.mjs";
import { collectScenes } from "../../packages/world-toolchain/src/scenes.mjs";
import { savePainting } from "../../packages/world-toolchain/src/shipped-scenes.mjs";
import { planFactory } from "../../scripts/ci/media-factory-deploy.mjs";

const root = resolve(import.meta.dirname, "../..");
const lighthouse = join(root, "examples/world-packs/shared-lighthouse");
const sound = { model: "studio/sound", maxMicrousd: 20000 };
const painter = { model: "studio/ink", maxMicrousd: 300000 };
const routes = { sound, painter, reader: { maxMicrousd: 30000 } };

async function plan(pack, making = routes) {
  const paid = { making, allowanceMicrousd: 360000, limitMicrousd: 360000 };
  return planFactory(
    { mediaFactory: { maxInstances: 1, paid } },
    { secrets: [{ name: "VERCEL_AI_GATEWAY_API_KEY", consumer: "runtime/model-gateway" }] },
    { VERCEL_AI_GATEWAY_API_KEY: crypto.randomUUID() },
    root,
    pack,
  );
}

it("plans offline without painting", async () => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
  onTestFinished(() => vi.unstubAllEnvs());
  const empty = await plan(join(root, "worlds/mirror-room"));
  expect(empty.plan.reports ?? []).toEqual([]);
  const result = await plan(lighthouse);
  expect(result.plan.paid).toBe(true);
  expect(result.objects).toBeUndefined();
  expect(await readdir(join(lighthouse, "picture/scenes")).catch((e) => e.code)).toBe("ENOENT");
});

async function recordedPack(place) {
  const pack = await mkdtemp(join(tmpdir(), "scene-plan-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const source = await readPackDirectory(lighthouse);
  await writePack(
    pack,
    await editVisitorPolicy(
      {
        manifest: JSON.parse(Buffer.from(source.manifest).toString()),
        resources: source.resources,
        dependencyArtifacts: [],
      },
      (policy) => ({
        ...policy,
        entities: policy.entities.map((item) =>
          item.id === "beacon.cistern" ? { ...item, discoverBy: "touch" } : item,
        ),
        spaces: policy.spaces.map((space) =>
          space.id === "beacon.tower" ? { ...space, dark: true } : space,
        ),
      }),
    ),
  );
  const goldens = join(pack, "playtest-goldens");
  await mkdir(goldens);
  await writeFile(
    join(goldens, "touch.json"),
    JSON.stringify({
      steps: [
        {
          player: 1,
          seated: 1,
          town: true,
          action: { kind: "touch" },
          outcome: "playing",
          state: { place, carried: [], score: null },
        },
      ],
    }),
  );
  const postgres = execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  vi.stubEnv("PATH", postgres + ":" + process.env.PATH);
  onTestFinished(() => vi.unstubAllEnvs());
  return { pack, goldens };
}

it("keeps the plan usable when a recorded play no longer matches", async () => {
  const { pack } = await recordedPack("Old hall");
  const result = await plan(pack);
  expect(result.objects).toBeUndefined();
  expect(result.plan.reports).toContain(
    "Recorded looks may be incomplete. Check local replay, playtest goldens and playtest-rulings.json before painting.",
  );
  expect(result.plan.reports).toContainEqual(
    expect.stringMatching(/^Chart gallery [a-f0-9]{64} missing painting$/u),
  );
});

it("reports missing newcomer and recorded paintings only for a paid painter", async () => {
  const { pack, goldens } = await recordedPack("Lighthouse hall");
  expect((await plan(pack, { sound })).plan.reports).toBeUndefined();
  const command =
    "From the pack directory containing manifest.json, paint missing scenes with the deployed WORLD_MEDIA settings: npx clockgrove media scenes --limit-microusd 360000";
  const missing = (place) =>
    expect.stringMatching(new RegExp("^" + place + " [a-f0-9]{64} missing painting$", "u"));
  const reports = (await plan(pack)).plan.reports;
  expect(reports).toEqual([
    missing("Lighthouse hall"),
    missing("Chart gallery"),
    missing("Lighthouse hall"),
    command,
  ]);
  expect(reports[0]).not.toBe(reports[2]);
  await rm(goldens, { recursive: true });
  const picture = pictureSettings();
  const scenes = await collectScenes(pack, picture, painter.model, undefined, { log: () => {} });
  const bytes = await readFile(join(root, "packages/world-toolchain/lighthouse.png"));
  for (const [key, { scene }] of scenes) {
    await savePainting(
      join(pack, "picture/scenes"),
      key,
      {
        scene,
        recipe: PAINTING_RECIPE,
        pictureLookDigest: picture.pictureLookDigest,
        painter: painter.model,
        reader: "reader",
        spentMicrousd: 0,
        type: "image/png",
        alt: scene.place,
      },
      bytes,
    );
    if (scene.place === "Lighthouse hall")
      expect((await plan(pack)).plan.reports).toEqual([reports[1], command]);
  }
  expect((await plan(pack)).plan.reports).toEqual([]);
});

it("media file painter keys match deployment and separate effort settings", async () => {
  const folder = await mkdtemp(join(tmpdir(), "scene-effort-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const pack = join(folder, "pack");
  await cp(lighthouse, pack, { recursive: true });
  const file = join(folder, "media.json");
  const model = "openai/gpt-image-2.6-sunburst";
  const picture = pictureSettings();
  const scenes = await collectScenes(pack, picture, model);
  const [original, { scene }] = scenes.entries().next().value;
  const key = (identity) =>
    createHash("sha256")
      .update(
        JSON.stringify(["painting", PAINTING_RECIPE, picture.pictureLookDigest, identity, scene]),
      )
      .digest("hex");
  expect(original).toBe(key(model));
  const identity = { model, quality: "medium", complexity: "low" };
  const expected = key(identity);
  const making = { ...routes, painter: { ...identity, maxMicrousd: 300000 } };
  await writeFile(
    file,
    JSON.stringify({ paid: { making, allowanceMicrousd: 360000, limitMicrousd: 360000 } }),
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await media(["scenes", "--pack", pack, "--media-file", file, "--limit-microusd", "0"]);
  expect(log).toHaveBeenCalledWith(scene.place + " " + expected, "limit");
  await savePainting(
    join(pack, "picture/scenes"),
    expected,
    {
      scene,
      recipe: PAINTING_RECIPE,
      pictureLookDigest: picture.pictureLookDigest,
      painter: identity,
      reader: "reader",
      spentMicrousd: 0,
      type: "image/png",
      alt: scene.place,
    },
    await readFile(join(root, "packages/world-toolchain/lighthouse.png")),
  );
  expect((await plan(pack, making)).settings.shipped.painter).toEqual(identity);
  const offline = await plan(pack, { sound });
  expect(offline.settings.shipped.painter).toBe(model);
  const manifest = offline.objects.find(({ key }) => key.endsWith(".json"));
  expect(JSON.parse(manifest.bytes.toString())[original].alt).toBe(scene.place);
  for (const change of [{ quality: "high" }, { complexity: "medium" }]) {
    const changed = await plan(pack, { ...making, painter: { ...making.painter, ...change } });
    expect(changed.settings.shipped).toBeUndefined();
    expect(changed.plan.reports).toContain(
      scene.place + " " + key({ ...identity, ...change }) + " missing painting",
    );
  }
});
