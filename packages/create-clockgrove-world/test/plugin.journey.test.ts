import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { gitEnvironment } from "../src/git.mjs";

it("packed plugin installs each harness layout with real bundled tools and preserves existing skills", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "world-plugin-"));
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, {
      cwd: scratch,
      encoding: "utf8",
      env: {
        ...process.env,
        npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
        npm_config_offline: "true",
      },
      timeout: 30_000,
    });
  const bin = (name: string, args: string[]) =>
    run(path.join(scratch, "node_modules/.bin", name), args);
  try {
    run("npm", [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      process.env.SCAFFOLD_TEST_TARBALL!,
    ]);
    const installed = path.join(scratch, "node_modules/create-clockgrove-world");
    const original = await readFile(
      path.join(installed, "plugin/skills/make-a-world/SKILL.md"),
      "utf8",
    );
    expect(
      JSON.parse(await readFile(path.join(installed, "plugin/.claude-plugin/plugin.json"), "utf8"))
        .name,
    ).toBe("make-a-world");
    expect(bin("create-clockgrove-world", ["--help"])).toContain("--brief");
    expect(bin("assetgrove", ["--help"])).toContain("init");
    const assetgrove = path.join(installed, "node_modules/@clockgrove/assetgrove");
    const assetManifest = JSON.parse(await readFile(path.join(assetgrove, "package.json"), "utf8"));
    const runtimePackages = [
      "jsonc-parser",
      "colorjs.io",
      "@jsquash/webp",
      "ktx2-encoder",
      "@contentauth/c2pa-wasm",
      "@audio/encode-ogg",
      "@audio/encode-opus",
    ];
    expect(assetManifest.bundledDependencies.sort()).toEqual(runtimePackages.sort());
    expect(Object.keys(assetManifest.dependencies).sort()).toEqual(runtimePackages.sort());
    const externalImports = JSON.parse(
      await readFile(path.join(assetgrove, "dist/cli/external-imports.json"), "utf8"),
    );
    expect(externalImports).toEqual(expect.arrayContaining(["jsonc-parser"]));
    const runtimeImports = JSON.parse(
      await readFile(path.join(assetgrove, "dist/cli/runtime-imports.json"), "utf8"),
    );
    expect(runtimeImports).toEqual(
      expect.arrayContaining([
        "colorjs.io/fn",
        "colorjs.io/src/CATs.js",
        "@jsquash/webp/codec/dec/webp_dec.wasm",
        "ktx2-encoder",
        "@contentauth/c2pa-wasm/c2pa.wasm",
        "@audio/encode-ogg/package.json",
        "@audio/encode-opus/package.json",
      ]),
    );
    const resolver = path.join(assetgrove, "dist/cli/resolve-externals.mjs");
    await writeFile(
      resolver,
      `import {access} from "node:fs/promises"; import {fileURLToPath} from "node:url"; for (const specifier of ${JSON.stringify(externalImports)}) await import(specifier); for (const specifier of ${JSON.stringify(runtimeImports)}) await access(fileURLToPath(import.meta.resolve(specifier)));\n`,
    );
    run(process.execPath, [resolver]);
    const picture = path.join(scratch, "skill-picture.png");
    await copyFile(path.resolve(import.meta.dirname, "fixtures/skill-picture.png"), picture);
    const source = await readFile(picture);
    const derivatives = ["mask.png", "mask.art.png", "preview.png"].map((suffix) =>
      path.join(scratch, `skill-picture.${suffix}`),
    );
    for (const derivative of derivatives) await writeFile(derivative, "unrelated existing file");
    expect(original).toContain("look sample --image <file>#use=local --segment none --json");
    const sampled = JSON.parse(
      bin("assetgrove", [
        "look",
        "sample",
        "--image",
        `${picture}#use=local`,
        "--segment",
        "none",
        "--json",
      ]),
    );
    expect(await readFile(picture)).toEqual(source);
    for (const derivative of derivatives)
      expect(await readFile(derivative, "utf8")).toBe("unrelated existing file");
    expect(sampled.look.tokens.palette.ground.$value).toEqual({
      colorSpace: "srgb",
      components: [0.9333, 0.9333, 0.9333],
      hex: "#eeeeee",
    });
    expect(sampled.look.tokens.palette.ink.$value.hex).toBe("#382110");
    const webp = path.join(scratch, "red.webp");
    // Four-by-four solid red, lossless WebP encoded with the pinned @jsquash/webp codec.
    await writeFile(
      webp,
      Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvA8AAAAcQ/Y/+ByKi/wEA", "base64"),
    );
    const webpSample = JSON.parse(
      bin("assetgrove", [
        "look",
        "sample",
        "--image",
        `${webp}#use=local`,
        "--segment",
        "none",
        "--json",
      ]),
    );
    expect(webpSample.look.tokens.palette.ground.$value.hex).toBe("#ff0000");
    const prices = JSON.parse(bin("assetgrove-prices", ["--json"]));
    expect(prices.length).toBeGreaterThan(0);
    expect(
      prices.every(
        (price: { usd: number; listedOn: string }) =>
          Number.isFinite(price.usd) && price.listedOn.length > 0,
      ),
    ).toBe(true);
    const brief = path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml");
    expect(
      JSON.parse(bin("clockgrove", ["brief", "check", "--brief", brief])).result.brief.name,
    ).toBe("Fixture lighthouse hall");
    for (const [harness, location] of [
      ["claude", ".clockgrove/make-a-world/plugin/skills/make-a-world"],
      ["codex", ".agents/skills/make-a-world"],
      ["copilot", ".github/skills/make-a-world"],
    ] as const) {
      const project = path.join(scratch, harness);
      const args = ["--harness", harness, "--directory", project];
      const result = JSON.parse(bin("make-a-world-install", args));
      expect(result.harness).toBe(harness);
      expect(await readFile(path.join(project, location, "SKILL.md"), "utf8")).toBe(original);
      const tools = JSON.parse(
        await readFile(path.join(project, location, "references/installed-tools.json"), "utf8"),
      );
      for (const name of [
        "create-clockgrove-world",
        "assetgrove",
        "assetgrove-prices",
        "clockgrove",
      ]) {
        expect(tools[name]).toHaveLength(1);
      }
      expect(run(tools.assetgrove[0], ["--help"])).toContain("init");
      if (harness === "claude")
        expect(result.launch).toEqual([
          "claude",
          "--plugin-dir",
          path.join(project, ".clockgrove/make-a-world/plugin"),
        ]);
      expect(() => bin("make-a-world-install", args)).toThrow();
      expect(await readFile(path.join(project, location, "SKILL.md"), "utf8")).toBe(original);
    }

    const world = path.join(scratch, "search-world");
    const settings = path.join(scratch, "config/settings.json");
    await mkdir(world);
    await writeFile(path.join(world, "package.json"), JSON.stringify({ private: true }));
    await mkdir(path.dirname(settings));
    const env = {
      ...gitEnvironment(),
      ASSETGROVE_CONFIG: settings,
      npm_config_offline: "true",
      npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
    };
    const config = {
      format: "assetgrove-settings/2",
      stateDir: path.join(scratch, "state"),
      extensions: [] as string[],
      providers: { gateway: { adapter: "vercel-ai-gateway" } },
      // The real planner checks inherited proxy variables even without a provider call.
      environment: { allow: ["NODE_USE_ENV_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] },
    };
    await writeFile(settings, JSON.stringify(config));
    const inWorld = (command: string, args: string[]) =>
      execFileSync(command, args, { cwd: world, env, encoding: "utf8", timeout: 30_000 });
    inWorld("git", ["init", "--initial-branch=main"]);
    const assetBin = path.join(scratch, "node_modules/.bin/assetgrove");
    const initialized = JSON.parse(
      inWorld(assetBin, [
        "init",
        "--directory",
        world,
        "--world=Fixture",
        "--look",
        path.resolve(import.meta.dirname, "../plugin/skills/make-a-world/references/look.json"),
        "--harness",
        "claude-code",
        "--json",
      ]),
    );
    expect(initialized.exitCode).toBe(0);
    config.extensions.push("@clockgrove/assetgrove-search");
    await writeFile(settings, JSON.stringify(config));
    const before = await readFile(settings, "utf8");
    const document = (args: string[]) => {
      const result = spawnSync(assetBin, [...args, "--json"], {
        cwd: world,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      return JSON.parse(result.stdout);
    };
    // Invalid pack names are refused before registry access, after the real CLI context loads.
    expect(document(["extensions", "add", "../outside"]).error.code).toBe("invalid_input");
    const spec = path.join(world, "lantern.json");
    await writeFile(
      spec,
      JSON.stringify({
        kind: "still",
        assetId: "lantern",
        animationFamily: "idle",
        subject: "garden lantern",
      }),
    );
    const estimate = [
      "estimate",
      "plan",
      "--args",
      JSON.stringify({
        spec,
        bible: path.join(world, ".assetgrove/art-direction/BIBLE.md"),
        profile: path.join(world, ".assetgrove/profile.json"),
        out: path.join(world, "lantern-plan.json"),
      }),
    ];
    expect(document(estimate).error.code).toBe("extension_unavailable");
    const search = path.dirname(
      createRequire(import.meta.url).resolve("@clockgrove/assetgrove-search/package.json"),
    );
    // Restore the actual package locally without setup, settings changes or a model download.
    inWorld("npm", [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--save-dev",
      search,
    ]);
    expect(
      JSON.parse(
        await readFile(
          path.join(world, "node_modules/@clockgrove/assetgrove-search/package.json"),
          "utf8",
        ),
      ).version,
    ).toBe(assetManifest.version);
    const forecast = document(estimate);
    expect(forecast.error).toBeUndefined();
    expect(forecast.exitCode).toBe(0);
    expect(forecast.forecastUsd).toBe(0.529392);
    expect(forecast.spend.limits[0].spentUsd).toBe(0);
    expect(forecast.nearMatches).toMatchObject({ searched: false, reason: "library-empty" });
    expect(await readFile(settings, "utf8")).toBe(before);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
