import { execFileSync, spawnSync } from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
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
    const installed = path.join(scratch, "node_modules/create-clockgrove");
    expect(await readdir(path.join(installed, "plugin"))).not.toContain("evals");
    const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"));
    // The release run sets the published versions; the archive under test carries the source ones.
    const sourceVersion = async (directory: string) =>
      JSON.parse(
        await readFile(
          path.resolve(import.meta.dirname, "../..", directory, "package.json"),
          "utf8",
        ),
      ).version as string;
    expect(manifest).toMatchObject({
      name: "create-clockgrove",
      version: await sourceVersion("create-clockgrove"),
      dependencies: { clockgrove: await sourceVersion("world-toolchain") },
    });
    const toolchain = JSON.parse(
      await readFile(path.join(installed, "node_modules/clockgrove/package.json"), "utf8"),
    );
    expect(Object.keys(manifest.bin).filter((name) => Object.hasOwn(toolchain.bin, name))).toEqual(
      [],
    );
    expect(run("npm", ["create", "clockgrove", "--", "--help"])).toContain("--brief");
    const original = await readFile(
      path.join(installed, "plugin/skills/make-a-world/SKILL.md"),
      "utf8",
    );
    expect(
      JSON.parse(await readFile(path.join(installed, "plugin/.claude-plugin/plugin.json"), "utf8"))
        .name,
    ).toBe("make-a-world");
    expect(bin("create-clockgrove", ["--help"])).toContain("--brief");
    expect(bin("assetgrove", ["--help"])).toContain("init");
    const assetgrove = path.join(installed, "node_modules/@clockgrove/assetgrove");
    const assetManifest = JSON.parse(await readFile(path.join(assetgrove, "package.json"), "utf8"));
    const runtimePackages = [
      "jsonc-parser",
      "@audio/encode-mp3",
      "@soundtouchjs/core",
      "@clockgrove/grovestore",
      "libheif-js",
      "mpg123-decoder",
      "@jsquash/webp",
      "ktx2-encoder",
      "@contentauth/c2pa-wasm",
      "@audio/encode-ogg",
      "@audio/encode-opus",
    ];
    expect(assetManifest.bundledDependencies.sort()).toEqual(runtimePackages.sort());
    expect(Object.keys(assetManifest.dependencies).sort()).toEqual(runtimePackages.sort());
    // Compare the three LGPL packages and both MPL packages with the npm originals.
    const upstream = await realpath(
      path.resolve(import.meta.dirname, "../node_modules/@clockgrove/assetgrove"),
    );
    const core = "@soundtouchjs/core";
    const lanczos = "@soundtouchjs/interpolation-strategy-lanczos";
    for (const name of ["@audio/encode-mp3", "libheif-js", "mpg123-decoder", core, lanczos]) {
      const parent =
        name === lanczos ? await realpath(path.resolve(upstream, "../..", core)) : upstream;
      const published = path.resolve(parent, "../..", name);
      const installedName = name === lanczos ? path.join(core, "node_modules", name) : name;
      const files = (await readdir(published, { recursive: true, withFileTypes: true }))
        .filter((file) => file.isFile())
        .map((file) => path.relative(published, path.join(file.parentPath, file.name)))
        .filter((file) => !file.startsWith("node_modules"));
      expect(files).toContain("README.md");
      for (const file of files)
        expect(
          (await readFile(path.join(assetgrove, "node_modules", installedName, file))).equals(
            await readFile(path.join(published, file)),
          ),
          `${name}/${file}`,
        ).toBe(true);
    }
    const notices = await readFile(path.join(assetgrove, "THIRD_PARTY_NOTICES.txt"), "utf8");
    for (const notice of [
      "@audio/encode-mp3@",
      "libheif-js@",
      "mpg123-decoder@",
      "LGPL-2.1-only\n",
      "@soundtouchjs/core@2.1.1 (MPL-2.0)",
      "@soundtouchjs/interpolation-strategy-lanczos@2.1.1 (MPL-2.0)",
      "Exhibit B -",
      "https://github.com/cutterbl/SoundTouchJS (packages/core, version 2.1.1)",
      "https://github.com/cutterbl/SoundTouchJS (packages/interpolation-strategy-lanczos, version 2.1.1)",
    ])
      expect(notices).toContain(notice);
    const externalImports = JSON.parse(
      await readFile(path.join(assetgrove, "dist/cli/external-imports.json"), "utf8"),
    );
    expect(externalImports).toEqual([
      "@audio/encode-mp3",
      "@soundtouchjs/core",
      "jsonc-parser",
      "libheif-js/wasm-bundle.js",
      "mpg123-decoder",
    ]);
    const runtimeImports = JSON.parse(
      await readFile(path.join(assetgrove, "dist/cli/runtime-imports.json"), "utf8"),
    );
    expect(runtimeImports).toEqual(
      expect.arrayContaining([
        "@clockgrove/grovestore",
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
    // Every Assetgrove command the skill names, with its options, is one the packaged version has.
    const skill = path.join(installed, "plugin/skills/make-a-world");
    const commands: string[] = JSON.parse(bin("assetgrove", ["--help", "--json"])).commands;
    const named = new Set<string>();
    const guides = (await readdir(skill, { recursive: true })).filter((file) =>
      file.endsWith(".md"),
    );
    expect(guides).toContain("references/paid.md");
    const instructions = (
      await Promise.all(guides.map((file) => readFile(path.join(skill, file), "utf8")))
    ).join("\n");
    // Put fenced shell lines in the same form as inline invocations.
    const examples = instructions.replace(/```sh\n([\s\S]*?)\n```/gu, (_, body: string) =>
      body
        .split("\n")
        .map((line) => `\`${line}\``)
        .join("\n"),
    );
    // Every command line must start with a prerequisite, a package bin or the private wrapper.
    const executables = ["node", "npm", "git", "cd", "clockgrove", ...Object.keys(manifest.bin)];
    for (const [, name] of examples.matchAll(/`([a-z][\w-]*) [^`]+`/gu)) {
      if (name === "offer-trigger") continue; // session helper syntax
      expect(executables).toContain(name);
    }
    for (const [, script] of examples.matchAll(/`node \.clockgrove\/([\w-]+\.mjs)/gu))
      await access(path.join(installed, "templates", script!));
    for (const [, span] of examples.matchAll(/`(?:npx )?assetgrove\s([^`]+)`/gu)) {
      const words = span!.split(/\s+/u);
      const command = [words.slice(0, 2).join(" "), words[0]!].find((name) =>
        commands.includes(name),
      );
      expect(command, `assetgrove ${span}`).toBeDefined();
      named.add(command!);
      const usage = bin("assetgrove", [...command!.split(" "), "--help"]);
      for (const option of words.filter((word) => word.startsWith("--")))
        expect(usage, `assetgrove ${span}`).toContain(option);
      const action = words[command!.split(" ").length];
      if (/^[a-z]+$/u.test(action ?? "")) expect(usage, `assetgrove ${span}`).toContain(action);
    }
    expect([...named]).toEqual(
      expect.arrayContaining(["bible", "look sample", "ls", "settings change", "confirm"]),
    );
    const cli = path.join(installed, "bin/clockgrove.mjs");
    const toolCommands = new Set(
      Array.from(examples.matchAll(/(?:`|^)clockgrove ([\w-]+ [\w-]+)/gmu), (match) => match[1]),
    );
    expect([...toolCommands].sort()).toEqual([
      "brief check",
      "pack build",
      "pack check",
      "pack from-text",
      "pack knowledge",
      "pack make",
      "pack walkthrough",
      "pack winnability",
      "world dev",
      "world playtest",
    ]);
    for (const command of toolCommands) {
      if (command?.startsWith("world ")) {
        const help = spawnSync(cli, [...command.split(" "), "--help"], { encoding: "utf8" });
        expect(help.stdout + help.stderr).toContain("Usage: ");
      } else {
        // Omit required fields to check dispatch without writing a pack.
        const probe = spawnSync(cli, command!.split(" "), { cwd: scratch, encoding: "utf8" });
        expect(JSON.parse(probe.stdout).refusal.code, command).toBe("MISSING_OPTION");
      }
    }
    for (const [, script] of examples.matchAll(/node <skill>\/(\S+\.mjs)/gu))
      await access(path.join(skill, script!));
    expect(examples.match(/`assetgrove-prices [^`]+`/gu)).toEqual(["`assetgrove-prices --json`"]);
    const help = bin("create-clockgrove", ["--help"]);
    for (const [, args] of examples.matchAll(/(?:`|^)create-clockgrove ([^`\n]+)/gmu)) {
      expect(args!.startsWith("--") || args!.split(" ")[0] === "publish", args).toBe(true);
      for (const word of args!
        .split(" ")
        .filter((word) => word.startsWith("--") || word === "publish"))
        expect(help).toContain(word);
    }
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
    expect(prices).toEqual(JSON.parse(bin("assetgrove", ["settings", "show", "--json"])).prices);
    expect(
      prices.every(
        (price: { usd: number; listedOn: string }) =>
          Number.isFinite(price.usd) && price.listedOn.length > 0,
      ),
    ).toBe(true);
    const brief = path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml");
    expect(
      JSON.parse(
        run(path.join(installed, "bin/clockgrove.mjs"), ["brief", "check", "--brief", brief]),
      ).result.brief.name,
    ).toBe("Fixture lighthouse hall");
    for (const [harness, location] of [
      ["claude-code", ".clockgrove/make-a-world/plugin/skills/make-a-world"],
      ["codex", ".agents/skills/make-a-world"],
      ["copilot-cli", ".github/skills/make-a-world"],
    ] as const) {
      const project = path.join(scratch, harness);
      const args = ["--harness", harness, "--directory", project];
      const result = JSON.parse(bin("make-a-world-install", args));
      expect(result.harness).toBe(harness);
      expect(await readFile(path.join(project, location, "SKILL.md"), "utf8")).toBe(original);
      const tools = JSON.parse(
        await readFile(path.join(project, location, "references/installed-tools.json"), "utf8"),
      );
      for (const name of ["create-clockgrove", "assetgrove", "assetgrove-prices", "clockgrove"]) {
        expect(tools[name]).toHaveLength(1);
        if (name !== "clockgrove")
          expect(tools[name][0]).toBe(path.join(installed, manifest.bin[name]));
      }
      expect(tools.clockgrove).toEqual([path.join(installed, "bin/clockgrove.mjs")]);
      expect(run(tools.assetgrove[0], ["--help"])).toContain("init");
      if (harness === "claude-code")
        expect(result.launch).toEqual([
          "claude",
          "--plugin-dir",
          path.join(project, ".clockgrove/make-a-world/plugin"),
        ]);
      expect(() => bin("make-a-world-install", args)).toThrow();
      expect(await readFile(path.join(project, location, "SKILL.md"), "utf8")).toBe(original);
    }

    const world = path.join(scratch, "add-on-world");
    const settings = path.join(scratch, "config/settings.json");
    await mkdir(world);
    await writeFile(path.join(world, "package.json"), JSON.stringify({ private: true }));
    await mkdir(path.dirname(settings));
    // The real planner refuses inherited proxy variables even without a provider call.
    const inherited = Object.entries(gitEnvironment()).filter(
      ([name]) => !/^(?:NODE_USE_ENV_PROXY|(?:HTTPS?|ALL)_PROXY)$/iu.test(name),
    );
    const env: NodeJS.ProcessEnv & { TMPDIR: string } = {
      ...Object.fromEntries(inherited),
      ASSETGROVE_CONFIG: settings,
      TMPDIR: path.join(scratch, "budget-temp"),
      NODE_DISABLE_COMPILE_CACHE: "1",
      npm_config_offline: "true",
      npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
    };
    await mkdir(env.TMPDIR);
    const config = {
      format: "assetgrove-settings/2",
      stateDir: path.join(scratch, "state"),
      extensions: [] as string[],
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
    config.extensions.push("@clockgrove/assetgrove-icons");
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
    const icons = path.dirname(
      createRequire(import.meta.url).resolve("@clockgrove/assetgrove-icons/package.json"),
    );
    // Restore the actual package locally without setup, settings changes or a model download.
    inWorld("npm", [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--save-dev",
      icons,
    ]);
    expect(
      JSON.parse(
        await readFile(
          path.join(world, "node_modules/@clockgrove/assetgrove-icons/package.json"),
          "utf8",
        ),
      ).version,
    ).toBe(assetManifest.version);
    const budget = path.join(
      scratch,
      "codex/.agents/skills/make-a-world/scripts/budget-estimate.mjs",
    );
    const forecast = JSON.parse(inWorld(process.execPath, [budget, ...estimate.slice(1)]));
    expect(forecast.error).toBeUndefined();
    expect(forecast.exitCode).toBe(0);
    expect(forecast.forecastUsd).toBe(0.529392);
    expect(forecast.spend.limits[0].spentUsd).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(before);
    await expect(access(path.join(config.stateDir, "spend.jsonl"))).rejects.toThrow();
    expect(await readdir(env.TMPDIR)).toEqual([]);
    await expect(access(path.join(world, "lantern-plan.json"))).rejects.toThrow();
    const freshEnv: NodeJS.ProcessEnv = {
      ...env,
      XDG_CONFIG_HOME: path.join(scratch, "fresh-config"),
      XDG_STATE_HOME: path.join(scratch, "fresh-state"),
    };
    const freshVariables = new Set(["ASSETGROVE_CONFIG", "VERCEL_AI_GATEWAY_API_KEY"]);
    for (const variable of Object.keys(freshEnv))
      if (freshVariables.has(variable.toUpperCase())) delete freshEnv[variable];
    const fresh = JSON.parse(
      execFileSync(process.execPath, [budget, ...estimate.slice(1)], {
        cwd: world,
        env: freshEnv,
        encoding: "utf8",
        timeout: 30_000,
      }),
    );
    expect(fresh.error).toBeUndefined();
    expect(fresh.exitCode).toBe(0);
    expect(fresh.forecastUsd).toBe(0.529392);
    expect(fresh.spend.limits[0].spentUsd).toBe(0);
    await expect(
      access(path.join(freshEnv.XDG_STATE_HOME!, "assetgrove/spend.jsonl")),
    ).rejects.toThrow();
    expect(await readdir(env.TMPDIR)).toEqual([]);
    await expect(
      access(path.join(freshEnv.XDG_CONFIG_HOME!, "assetgrove/settings.json")),
    ).rejects.toThrow();
    await expect(access(path.join(world, "lantern-plan.json"))).rejects.toThrow();
    const configured = JSON.stringify({
      ...config,
      providers: { gateway: { adapter: "vercel-ai-gateway" } },
    });
    await writeFile(settings, configured);
    expect(JSON.parse(inWorld(process.execPath, [budget, ...estimate.slice(1)])).forecastUsd).toBe(
      0.529392,
    );
    expect(await readFile(settings, "utf8")).toBe(configured);
    const refused = spawnSync(process.execPath, [budget, "unknown", "--args", "{}"], {
      cwd: world,
      env: freshEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(refused.status).toBe(2);
    expect(JSON.parse(refused.stdout).error.code).toBe("invalid_input");
    expect(await readdir(env.TMPDIR)).toEqual([]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
