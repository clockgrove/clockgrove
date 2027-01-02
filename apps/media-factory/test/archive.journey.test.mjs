// test-tier: 1
// test-seconds: 8
// test-claim: The published factory installs alone, draws and mixes with licensed dependencies.
// test-reason: Pack the real command and install npm's native image and sound dependencies outside the checkout.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { test } from "vitest";
import wavefile from "wavefile";
import { ambience, answer, files, ink } from "./fixture.mjs";

test("installed factory draws and mixes with licensed dependencies", () => {
  const cwd = mkdtempSync(join(tmpdir(), "factory-install-"));
  const run = (program, args, input) =>
    execFileSync(program, args, {
      cwd,
      input,
      env: { ...process.env, NODE_PATH: "", XDG_CACHE_HOME: cwd },
    });
  try {
    const archive = run(process.execPath, [
      join(import.meta.dirname, "../../../scripts/ci/media-factory-pack.mjs"),
      cwd,
    ])
      .toString()
      .trim();
    // Supply the platform packages from the frozen install, as npm would from its cache.
    const sharpManifest = realpathSync(
      join(import.meta.dirname, "../node_modules/sharp/package.json"),
    );
    const resolve = createRequire(sharpManifest).resolve;
    const native = Object.keys(JSON.parse(readFileSync(sharpManifest, "utf8")).optionalDependencies)
      .map((name) =>
        resolve
          .paths(name)
          .map((base) => join(base, name))
          .find((dir) => existsSync(join(dir, "package.json"))),
      )
      .filter(Boolean)
      .map((dir) => realpathSync(dir));
    run("npm", [
      "install",
      "--offline",
      "--cache",
      join(cwd, "cache"),
      "--install-links",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      archive,
      ...native,
    ]);
    const dir = join(cwd, "node_modules/@clockgrove/media-factory");
    const read = (name) => readFileSync(join(dir, name), "utf8");
    const manifest = JSON.parse(read("package.json"));
    assert.equal(
      manifest.clockgroveRevision,
      execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
    const installed = createRequire(join(cwd, "package.json"));
    assert.equal(
      installed.resolve("@clockgrove/media-factory/clockgrove-media"),
      join(dir, "clockgrove-media.mjs"),
    );
    const notices = read("THIRD_PARTY_NOTICES.txt");
    for (const [name, version] of Object.entries(manifest.dependencies))
      assert.ok(notices.includes(name + "@" + version + " ("), name);
    for (const file of globSync("node_modules/{*,@*/*}/package.json", { cwd: dir })) {
      const library = JSON.parse(read(file));
      assert.ok(notices.includes(library.name + "@" + library.version + " ("), library.name);
    }
    for (const name of [
      "sharp",
      "heic-decode",
      "libheif-js",
      "@audio/encode-mp3",
      "mpg123-decoder",
      "codec-parser",
    ])
      assert.equal(JSON.parse(read("node_modules/" + name + "/package.json")).name, name);
    for (const folder of native) {
      const { name, version } = JSON.parse(readFileSync(join(folder, "package.json")));
      assert.equal(manifest.optionalDependencies[name], version);
    }
    assert.match(notices, /@clockgrove\/assetgrove-make@[^ ]+ \(MIT\)\s+MIT License/u);
    assert.match(
      notices,
      /libheif-js@[^ ]+ \(LGPL-3.0-or-later\)\s+GNU LESSER GENERAL PUBLIC LICENSE/u,
    );
    assert.match(notices, /heic-decode@[^ ]+ \(ISC\)\s+The ISC License/u);
    assert.match(notices, /GNU LIBRARY GENERAL PUBLIC LICENSE/iu);
    function invoke(job, header) {
      const output = run(
        join(cwd, "node_modules/.bin/clockgrove-media"),
        [job],
        JSON.stringify(header) + "\n",
      );
      const end = output.indexOf(10);
      return [JSON.parse(output.subarray(0, end)), output.subarray(end + 1)];
    }
    const fonts = globSync("*.ttf", { cwd: join(import.meta.dirname, "../src/picture/fonts") });
    assert.ok(fonts.includes("Literata.ttf"));
    for (const filename of fonts) {
      const name = filename.slice(0, -4);
      for (const suffix of [".ttf", "-OFL.txt"]) {
        const file = "fonts/" + name + suffix;
        assert.deepEqual(
          readFileSync(join(dir, file)),
          readFileSync(join(import.meta.dirname, "../src/picture", file)),
        );
      }
    }
    const [picture, png] = invoke("draw", { answer });
    const config = join(cwd, "empty.conf");
    writeFileSync(config, "<fontconfig></fontconfig>");
    const styled = { ...answer, look: { ...answer.look, name: "𝕬𝖉𝖆 𐌰𐌽𐌰 𞤀𞤣𞤢 \u{F0000}" } };
    const [, styledPng] = invoke("draw", { answer: styled });
    assert.notDeepEqual(styledPng, png);
    for (const [input, expected] of [
      [answer, png],
      [styled, styledPng],
    ]) {
      const empty = execFileSync(join(cwd, "node_modules/.bin/clockgrove-media"), ["draw"], {
        cwd,
        input: JSON.stringify({ answer: input }) + "\n",
        env: { ...process.env, NODE_PATH: "", FONTCONFIG_FILE: config },
      });
      assert.deepEqual(empty.subarray(empty.indexOf(10) + 1), expected);
    }
    assert.equal(
      picture.alt,
      "You are in Long cave, in the light. Ways out: north to Bat hall. Here: Coin, Coin, Rope. You carry: Lantern (lit). With you: no one.",
    );
    const wav = new wavefile.WaveFile();
    wav.fromScratch(
      1,
      24000,
      "16",
      Int16Array.from({ length: 240000 }, (_, i) => Math.round(8000 * Math.sin(i / 10))),
    );
    const sounds = Object.fromEntries(
      ["dark", "daylight", "illuminated"].map((light) => ["light." + light, light + ".wav"]),
    );
    const [clip, audio] = invoke("sound", {
      kind: "clip",
      answer,
      look: { ...ink, sounds },
      files: {
        ...files,
        ...Object.fromEntries(
          Object.values(sounds).map((name) => [
            name,
            Buffer.from(wav.toBuffer()).toString("base64"),
          ]),
        ),
      },
    });
    assert.equal(clip.transcript[0].words, "You are in Long cave, in the light.");
    assert.ok(audio.length);
    // Only packing puts the client's modules in this order: a standing sound was once refused here.
    const { answer: _game, ...bed } = ambience;
    const [humming, heard] = invoke("sound", {
      ...bed,
      world: {
        place: { id: "cave", name: "Long cave", description: "A cave." },
        things: [],
        carried: [],
        heard: [
          { sound: "The stone hums.", text: "The stone hums, below.", exit: "down", distanceM: 2 },
        ],
        lines: [],
      },
    });
    assert.equal(humming.error, undefined);
    assert.ok(heard.length);
    return sharp(png)
      .metadata()
      .then((meta) => assert.equal(meta.format, "png"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
