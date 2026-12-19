#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

const directory = path.resolve(import.meta.dirname, "..");
const root = path.resolve(directory, "../..");
const [destination, archive] = process.argv.slice(2).filter((arg) => arg !== "--");
const output = path.resolve(destination ?? path.join(directory, ".release"));
const importResolutions = new Map();
const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "create-world-pack-"));
try {
  const npmCache = path.join(scratch, "npm-cache");
  const packEnvironment = {
    ...process.env,
    NPM_CONFIG_CACHE: npmCache,
    npm_config_cache: npmCache,
  };
  const stage = path.join(scratch, "package");
  await mkdir(path.join(stage, "bin"), { recursive: true });
  await mkdir(path.join(stage, "templates"));
  await cp(path.join(directory, "templates/world"), path.join(stage, "templates/world"), {
    recursive: true,
  });
  await mkdir(path.join(stage, "node_modules/clockgrove"), { recursive: true });
  const toolchain = archive
    ? path.resolve(archive)
    : execFileSync(
        process.execPath,
        [path.join(root, "packages/world-toolchain/release/pack.mjs"), scratch],
        { encoding: "utf8", env: packEnvironment },
      ).trim();
  const bundledArchive = path.join(stage, "toolchain.tgz");
  await copyFile(toolchain, bundledArchive);
  if (archive) {
    const expected = JSON.parse(
      await readFile(path.join(root, "packages/world-toolchain/package.json"), "utf8"),
    );
    const supplied = JSON.parse(
      execFileSync("tar", ["-xzOf", bundledArchive, "package/package.json"], { encoding: "utf8" }),
    );
    if (supplied.name !== expected.name || supplied.version !== expected.version)
      throw new Error(`Expected toolchain archive for ${expected.name}@${expected.version}`);
  }
  execFileSync("tar", [
    "-xzf",
    bundledArchive,
    "--strip-components=1",
    "-C",
    path.join(stage, "node_modules/clockgrove"),
  ]);
  await copyFile(path.join(directory, "src/cli.mjs"), path.join(stage, "bin/cli.mjs"));
  await chmod(path.join(stage, "bin/cli.mjs"), 0o755);
  await copyFile(
    path.join(directory, "src/assetgrove-init.mjs"),
    path.join(stage, "bin/assetgrove-init.mjs"),
  );
  await cp(path.join(directory, "plugin"), path.join(stage, "plugin"), { recursive: true });
  await copyFile(
    path.join(directory, "src/install-skill.mjs"),
    path.join(stage, "bin/install-skill.mjs"),
  );
  for (const [name, target] of [
    ["assetgrove", "../node_modules/@clockgrove/assetgrove/dist/cli.js"],
    ["clockgrove", "../node_modules/clockgrove/bin/clockgrove.mjs"],
  ]) {
    await writeFile(
      path.join(stage, "bin", `${name}.mjs`),
      `#!/usr/bin/env node\nimport ${JSON.stringify(target)};\n`,
    );
    await chmod(path.join(stage, "bin", `${name}.mjs`), 0o755);
  }
  await chmod(path.join(stage, "bin/install-skill.mjs"), 0o755);
  for (const name of ["git.mjs", "publish.mjs"])
    await copyFile(path.join(directory, "src", name), path.join(stage, "bin", name));
  const publisher = await build({
    entryPoints: [path.join(directory, "src/github.mjs")],
    outfile: path.join(stage, "bin/github.mjs"),
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
  });
  const publisherInputs = Object.values(publisher.metafile.outputs).flatMap((output) =>
    Object.entries(output.inputs)
      .filter(([, contribution]) => contribution.bytesInOutput > 0)
      .map(([name]) => name),
  );
  await writeFile(path.join(stage, "THIRD_PARTY_NOTICES.txt"), await notices(publisherInputs));
  await copyFile(path.join(directory, "src/check.mjs"), path.join(stage, "templates/check.mjs"));
  for (const name of ["replay-world.mjs", "browser.mjs"])
    await copyFile(
      path.join(root, "templates/game-target/scripts", name),
      path.join(stage, "templates", name),
    );
  for (const name of ["LICENSE", "README.md"])
    await copyFile(path.join(name === "LICENSE" ? root : directory, name), path.join(stage, name));
  const resolver = createRequire(path.join(directory, "package.json"));
  const assetgrove = path.dirname(resolver.resolve("@clockgrove/assetgrove/package.json"));
  const assetTarget = path.join(stage, "node_modules/@clockgrove/assetgrove");
  await mkdir(path.join(assetTarget, "dist/cli"), { recursive: true });
  const runtimeImports = new Set();
  const runtimeFiles = new Set();
  const moduleUrls = {
    name: "assetgrove-module-urls",
    setup(builder) {
      builder.onLoad({ filter: /\.js$/ }, async ({ path: file }) => {
        if (!file.startsWith(`${assetgrove}${path.sep}`)) return undefined;
        let source = await readFile(file, "utf8");
        if (file === path.join(assetgrove, "dist/cli/main.js")) {
          const strict = "spec.reportsPacks && { tolerantPacks: true }";
          if (!source.includes(strict)) throw new Error("Assetgrove pack-loading dispatch changed");
          source = source.replace(
            strict,
            '(spec.reportsPacks || spec.name === "extensions add" || spec.name === "look sample" || (spec.name === "bible" && args.action === "preview")) && { tolerantPacks: true }',
          );
        }
        auditRuntimeImports(source, file, runtimeImports, runtimeFiles);
        const original = path
          .relative(path.join(assetgrove, "dist/cli"), file)
          .split(path.sep)
          .join("/");
        return {
          contents: source.replaceAll(
            "import.meta.url",
            `new URL(${JSON.stringify(original)}, import.meta.url).href`,
          ),
          loader: "js",
        };
      });
    },
  };
  const { defaultRoutePrices, renderPriceTable } = await import(
    pathToFileURL(path.join(assetgrove, "dist/prices.js"))
  );
  const priceSnapshot = defaultRoutePrices();
  // The pinned catalogue is pure data; evaluate upstream pricing once without shipping its SDK graph.
  const priceCatalogue = {
    name: "assetgrove-price-catalogue",
    setup(builder) {
      builder.onResolve({ filter: /^@clockgrove\/assetgrove\/dist\/prices\.js$/ }, () => ({
        path: "catalogue",
        namespace: "price-catalogue",
      }));
      builder.onResolve({ filter: /^clockgrove:price-snapshot$/ }, () => ({
        path: "snapshot",
        namespace: "price-catalogue",
      }));
      builder.onLoad({ filter: /^catalogue$/, namespace: "price-catalogue" }, () => ({
        contents:
          'import snapshot from "clockgrove:price-snapshot"; export const defaultRoutePrices = () => snapshot.prices; export const renderPriceTable = () => snapshot.table;',
        loader: "js",
      }));
      builder.onLoad({ filter: /^snapshot$/, namespace: "price-catalogue" }, () => ({
        contents: JSON.stringify({ prices: priceSnapshot, table: renderPriceTable(priceSnapshot) }),
        loader: "json",
      }));
    },
  };
  const prices = await build({
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: true,
    entryPoints: [path.join(directory, "src/assetgrove-prices.mjs")],
    outfile: path.join(assetTarget, "dist/cli/prices.js"),
    plugins: [priceCatalogue],
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    banner: {
      js: 'import { isBuiltin, createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  const priceInputs = Object.values(prices.metafile.outputs).flatMap((output) =>
    Object.entries(output.inputs)
      .filter(([, value]) => value.bytesInOutput > 0)
      .map(([name]) => name),
  );
  await writeFile(
    path.join(stage, "THIRD_PARTY_NOTICES.txt"),
    await notices([...publisherInputs, ...priceInputs]),
  );
  await writeFile(
    path.join(stage, "bin/assetgrove-prices.mjs"),
    '#!/usr/bin/env node\nimport "../node_modules/@clockgrove/assetgrove/dist/cli/prices.js";\n',
  );
  await chmod(path.join(stage, "bin/assetgrove-prices.mjs"), 0o755);
  await copyFile(
    path.join(directory, "templates/key-recipe.mjs"),
    path.join(stage, "templates/key-recipe.mjs"),
  );
  const { loadSettings } = await import(pathToFileURL(path.join(assetgrove, "dist/settings.js")));
  const { HARNESSES, keyRecipe: officialKeyRecipe } = await import(
    pathToFileURL(path.join(assetgrove, "dist/keys.js"))
  );
  const recipeConfig = path.join(scratch, "recipe-config", "settings.json");
  const recipeStateHome = path.join(scratch, "recipe-state");
  await mkdir(path.dirname(recipeConfig));
  await writeFile(recipeConfig, JSON.stringify({ format: "assetgrove-settings/2" }));
  const recipeSettings = loadSettings({
    env: {
      ...process.env,
      ASSETGROVE_CONFIG: recipeConfig,
      XDG_STATE_HOME: recipeStateHome,
      LOCALAPPDATA: recipeStateHome,
    },
  });
  const replacements = ["configDir", "stateDir"]
    .flatMap((name) => {
      const directory = recipeSettings[name];
      const plain = directory.replaceAll("\\", "/").replace(/\/+$/u, "");
      return [
        [`//${plain.replace(/^\/+/u, "")}/**`, `//<${name}>/**`],
        [plain, `<${name}>`],
        [directory, `<${name}>`],
      ];
    })
    .sort(([left], [right]) => right.length - left.length);
  const portableRecipes = Object.fromEntries(
    HARNESSES.map((harness) => {
      const generated = officialKeyRecipe(harness, recipeSettings);
      const recipe = {
        harness,
        steps: generated.steps.map((step) => ({
          id: step.id,
          status: "needs-person",
          detail: `${step.title}. ${step.text}`,
          ...(step.rules && { rules: step.rules }),
          ...(step.settings && { settings: step.settings }),
        })),
      };
      return [
        harness,
        JSON.parse(
          JSON.stringify(recipe, (_key, value) => {
            if (typeof value !== "string") return value;
            for (const [from, to] of replacements) value = value.replaceAll(from, to);
            return value;
          }),
        ),
      ];
    }),
  );
  for (const recipe of Object.values(portableRecipes)) {
    for (const step of recipe.steps) {
      if (!step.id.endsWith(".user-scope")) continue;
      step.detail = step.detail
        .replace(
          "node <game>/node_modules/@clockgrove/assetgrove/dist/cli.js mcp",
          "node <game>/.clockgrove/key-recipe.mjs --mcp",
        )
        .replace(
          '["<game>/node_modules/@clockgrove/assetgrove/dist/cli.js", "mcp"]',
          '["<game>/.clockgrove/key-recipe.mjs", "--mcp"]',
        );
    }
    // Assetgrove 0.3.10 protects only configDir in Copilot; protect its separate ledger too.
    const copilot = recipe.steps.find((step) => step.id === "copilot-cli.deny-read");
    if (copilot) {
      copilot.detail +=
        " Also add <stateDir> to sandbox.userPolicy.filesystem.deniedPaths to protect the spend ledger.";
      copilot.rules.sandboxDenyRead.push("<stateDir>");
    }
  }
  await writeFile(
    path.join(assetTarget, "dist/cli/portable-key-recipes.json"),
    `${JSON.stringify(portableRecipes)}\n`,
  );
  const recipeTemplates = {
    name: "assetgrove-portable-key-recipes",
    setup(builder) {
      builder.onResolve({ filter: /^clockgrove:portable-key-recipes$/ }, () => ({
        path: "recipes",
        namespace: "key-recipes",
      }));
      builder.onLoad({ filter: /^recipes$/, namespace: "key-recipes" }, () => ({
        contents: JSON.stringify(portableRecipes),
        loader: "json",
      }));
    },
  };
  const keyRecipe = await build({
    entryPoints: [path.join(directory, "src/key-recipe.mjs")],
    outfile: path.join(assetTarget, "dist/cli/key-recipe.js"),
    banner: {
      js: 'import { isBuiltin, createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    alias: {
      "@clockgrove/assetgrove/dist/settings.js": path.join(assetgrove, "dist/settings.js"),
    },
    plugins: [moduleUrls, recipeTemplates],
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: true,
  });
  const bundled = await build({
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: true,
    stdin: {
      contents:
        'export * from "./main.js"; export { createRunContext } from "../commands/context.js"; export { initCommand } from "../commands/init.js"; export { parseCommandLine, runCommand } from "../commands/runner.js"; export { resultDocument } from "../commands/result.js";',
      resolveDir: path.join(assetgrove, "dist/cli"),
      sourcefile: "assetgrove-entry.js",
    },
    outfile: path.join(assetTarget, "dist/cli/main.js"),
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    external: ["jsonc-parser"],
    platform: "node",
    format: "esm",
    target: "node24",
    banner: {
      js: 'import { isBuiltin, createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    plugins: [moduleUrls],
  });
  await writeFile(
    path.join(assetTarget, "dist/cli.js"),
    'import { main } from "./cli/main.js"; process.exitCode = await main(process.argv.slice(2));\n',
  );
  for (const name of ["skills", "policy"])
    await cp(path.join(assetgrove, name), path.join(assetTarget, name), { recursive: true });
  const assetManifest = JSON.parse(await readFile(path.join(assetgrove, "package.json"), "utf8"));
  const assetResolver = path.join(assetgrove, "package.json");
  const externalImports = new Set(
    Object.values(bundled.metafile.outputs).flatMap((output) =>
      output.imports
        .filter(
          (entry) =>
            entry.external &&
            ["import-statement", "dynamic-import"].includes(entry.kind) &&
            !isBuiltin(entry.path),
        )
        .map((entry) => entry.path),
    ),
  );
  const dependencyInputs = [];
  assetManifest.dependencies = {};
  // Sorted, so the staged manifest is byte-identical across builds (the release compares builds).
  for (const specifier of [...new Set([...externalImports, ...runtimeImports])].sort()) {
    if (isBuiltin(specifier)) continue;
    const name = packageName(specifier);
    const manifest = await shipDependency(
      name,
      assetResolver,
      path.join(assetTarget, "node_modules"),
      dependencyInputs,
    );
    assetManifest.dependencies[name] = manifest.version;
  }
  assetManifest.bundledDependencies = Object.keys(assetManifest.dependencies);
  assetManifest.files = [
    ...new Set([...assetManifest.files, "LICENSE", "THIRD_PARTY_NOTICES.txt"]),
  ];
  await copyFile(path.join(assetgrove, "LICENSE"), path.join(assetTarget, "LICENSE"));
  const stagedResolver = path.join(assetTarget, "package.json");
  for (const specifier of new Set([...externalImports, ...runtimeImports])) {
    if (!isBuiltin(specifier))
      await access(fileURLToPath(importResolve(stagedResolver, specifier)));
  }
  for (const file of runtimeFiles) {
    const sourceRoot = await packageRoot(file);
    const manifest = JSON.parse(await readFile(path.join(sourceRoot, "package.json"), "utf8"));
    await access(
      path.join(assetTarget, "node_modules", manifest.name, path.relative(sourceRoot, file)),
    );
  }
  await writeFile(
    path.join(assetTarget, "dist/cli/external-imports.json"),
    `${JSON.stringify([...externalImports].sort(), null, 2)}\n`,
  );
  await writeFile(
    path.join(assetTarget, "dist/cli/runtime-imports.json"),
    `${JSON.stringify([...runtimeImports].sort(), null, 2)}\n`,
  );
  await writeFile(
    path.join(assetTarget, "package.json"),
    `${JSON.stringify(assetManifest, null, 2)}\n`,
  );
  const inputs = Object.values(bundled.metafile.outputs).flatMap((output) =>
    Object.entries(output.inputs)
      .filter(([, contribution]) => contribution.bytesInOutput > 0)
      .map(([name]) => name),
  );
  await writeFile(
    path.join(assetTarget, "THIRD_PARTY_NOTICES.txt"),
    await notices([
      ...inputs,
      ...dependencyInputs,
      ...Object.values(keyRecipe.metafile.outputs).flatMap((output) => Object.keys(output.inputs)),
    ]),
  );
  const playwright = path.dirname(resolver.resolve("playwright-core/package.json"));
  const playwrightPack = execFileSync(
    "npm",
    ["pack", playwright, "--silent", "--ignore-scripts", "--pack-destination", scratch],
    { encoding: "utf8", env: packEnvironment },
  ).trim();
  await copyFile(path.join(scratch, playwrightPack), path.join(stage, "playwright-core.tgz"));
  const source = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  delete source.private;
  delete source.devDependencies;
  delete source.scripts;
  delete source.dependencies["@octokit/rest"];
  delete source.dependencies["playwright-core"];
  const bundledToolchain = JSON.parse(
    await readFile(path.join(stage, "node_modules/clockgrove/package.json"), "utf8"),
  );
  source.dependencies.clockgrove = bundledToolchain.version;
  source.clockgroveProtocolVersion = bundledToolchain.clockgroveProtocolVersion;
  source.bundledDependencies = Object.keys(source.dependencies);
  source.bin = {
    "create-clockgrove": "bin/cli.mjs",
    "make-a-world-install": "bin/install-skill.mjs",
    assetgrove: "bin/assetgrove.mjs",
    "assetgrove-prices": "bin/assetgrove-prices.mjs",
  };
  source.files = [
    "bin",
    "plugin",
    "templates",
    "toolchain.tgz",
    "playwright-core.tgz",
    "THIRD_PARTY_NOTICES.txt",
  ];
  await writeFile(path.join(stage, "package.json"), `${JSON.stringify(source, null, 2)}\n`);
  await mkdir(output, { recursive: true });
  const result = execFileSync(
    "npm",
    ["pack", stage, "--silent", "--ignore-scripts", "--pack-destination", output],
    { encoding: "utf8", cwd: scratch, env: packEnvironment },
  ).trim();
  console.log(path.join(output, result));
} finally {
  await rm(scratch, { recursive: true, force: true });
}

async function notices(inputs) {
  const packages = new Map();
  for (const input of inputs) {
    if (!input.includes("node_modules/")) continue;
    let current = path.dirname(path.resolve(root, input));
    while (current !== path.dirname(current)) {
      try {
        const manifest = JSON.parse(await readFile(path.join(current, "package.json"), "utf8"));
        if (manifest.name) {
          packages.set(current, manifest);
          break;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      current = path.dirname(current);
    }
  }
  const supplemental = {
    "@ai-sdk/provider-utils@5.0.86": "ai-sdk-provider-utils-5.0.86.LICENSE",
    "@nodable/entities@3.1.0": "nodable-entities-3.1.0.LICENSE",
    "@audio/biquad@1.3.0": "audio-biquad-1.3.0.LICENSE",
    "@audio/weighting-k@1.3.1": "audio-weighting-k-1.3.1.LICENSE",
    "@audio/loudness-lufs@1.2.0": "audio-loudness-lufs-1.2.0.LICENSE",
    "@audio/loudness-truepeak@1.1.7": "audio-loudness-truepeak-1.1.7.LICENSE",
    "spdx-license-ids@3.0.24": "spdx-license-ids-3.0.24.NOTICE",
    "spdx-exceptions@2.5.0": "spdx-exceptions-2.5.0.NOTICE",
    "@audio/resample-polyphase@1.1.1": "audio-resample-polyphase-1.1.1.LICENSE",
  };
  const sections = await Promise.all(
    ["Apache-2.0", "CC0-1.0", "CC-BY-3.0"].map(
      async (license) =>
        `${license}\n${await readFile(path.join(root, "LICENSES", `${license}.txt`), "utf8")}`,
    ),
  );
  for (const [current, manifest] of [...packages].sort((a, b) =>
    a[1].name.localeCompare(b[1].name),
  )) {
    const files = (await readdir(current, { withFileTypes: true }))
      .filter(
        (entry) => entry.isFile() && /^(?:licen[sc]e|copying|notice)(?:[.-]|$)/iu.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort();
    if (!files.length) {
      const file = supplemental[`${manifest.name}@${manifest.version}`];
      if (!file) throw new Error(`Bundled dependency ${manifest.name} has no licence notice`);
      sections.push(
        `${manifest.name}@${manifest.version} (${manifest.license})\n${await readFile(path.join(directory, "release/notices", file), "utf8")}`,
      );
      continue;
    }
    const texts = await Promise.all(
      files.map(async (name) => `${name}\n${await readFile(path.join(current, name), "utf8")}`),
    );
    sections.push(
      `${manifest.name}@${manifest.version} (${manifest.license ?? "see notice"})\n${texts.join("\n")}`,
    );
  }
  return `${sections.join("\n\n")}\n`;
}

function packageName(specifier) {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}

async function packageRoot(file) {
  let current = path.dirname(file);
  while (current !== path.dirname(current)) {
    try {
      await access(path.join(current, "package.json"));
      return current;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    current = path.dirname(current);
  }
  throw new Error(`No package manifest for runtime target ${file}`);
}

async function shipDependency(name, resolver, destination, inputs, ancestors = new Map()) {
  const source = await packageRoot(fileURLToPath(importResolve(resolver, name)));
  const manifest = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
  if (ancestors.get(name) === source) return manifest;
  const chain = new Map(ancestors).set(name, source);
  const target = path.join(destination, name);
  await cp(source, target, {
    recursive: true,
    filter: (file) => {
      const relative = path.relative(source, file).split(path.sep);
      if (
        relative.some((part) =>
          ["node_modules", "test", "tests", "fixtures", "scripts"].includes(part),
        )
      )
        return false;
      // These are private CLI dependencies. Keep executable modules, codecs and notices.
      if (
        !statSync(file).isDirectory() &&
        !/^(?:package\.json|licen[sc]e\b.*|notice\b.*|third_party_notices\b.*|.*\.(?:[cm]?js|wasm))$/iu.test(
          path.basename(file),
        )
      )
        return false;
      if (name === "jsonc-parser" && relative[0] === "lib" && relative[1] === "esm") return false;
      if (name === "colorjs.io" && relative[0] === "src" && file.endsWith(".js")) return false;
      return (
        name !== "colorjs.io" ||
        relative[0] !== "dist" ||
        relative.length === 1 ||
        ["color.cjs", "color-fn.cjs"].includes(relative[1])
      );
    },
  });
  if (name === "jsonc-parser") {
    // Node loads the UMD main entry. The module field targets bundlers.
    delete manifest.module;
    await writeFile(path.join(target, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  if (name === "colorjs.io") {
    // One split graph keeps the class and mutable registries shared by every ESM entry.
    await build({
      entryPoints: ["index", "index-fn", "CATs"].map((entry) =>
        path.join(source, "src", `${entry}.js`),
      ),
      outdir: path.join(target, "src"),
      chunkNames: "chunks/[name]-[hash]",
      bundle: true,
      splitting: true,
      platform: "node",
      format: "esm",
      target: "node24",
      minify: true,
    });
    for (const entry of ["color", "color-fn"])
      await copyFile(
        path.join(source, "dist", `${entry}.min.cjs`),
        path.join(target, "dist", `${entry}.cjs`),
      );
  }
  inputs.push(path.join(source, "package.json"));
  const nestedResolver = path.join(source, "package.json");
  for (const dependency of Object.keys(manifest.dependencies ?? {}))
    await shipDependency(
      dependency,
      nestedResolver,
      path.join(target, "node_modules"),
      inputs,
      chain,
    );
  return manifest;
}

function auditRuntimeImports(source, file, imports, files) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const constants = new Map();
  const resolver = file;
  const evaluate = (node) => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node) && constants.has(node.text))
      return evaluate(constants.get(node.text));
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) value += evaluate(span.expression) + span.literal.text;
      return value;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "__rewriteRelativeImportExtension"
    )
      return evaluate(node.arguments[0]);
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "import.meta.resolve") {
      const specifier = evaluate(node.arguments[0]);
      imports.add(specifier);
      return importResolve(resolver, specifier);
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "href" &&
      ts.isNewExpression(node.expression) &&
      node.expression.expression.getText(ast) === "URL"
    ) {
      const [relative, base] = node.expression.arguments;
      return new URL(evaluate(relative), evaluate(base)).href;
    }
    throw new Error(`Unresolved runtime import in ${file}: ${node.getText(ast)}`);
  };
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(ast);
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "import.meta.resolve")
      evaluate(node);
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      !ts.isStringLiteralLike(node.arguments[0])
    ) {
      // These upstream entry points import user-selected modules, not package dependencies.
      if (
        !["extensions/registry.js", "providers/script.js"].some((suffix) => file.endsWith(suffix))
      ) {
        const specifier = evaluate(node.arguments[0]);
        if (specifier.startsWith("file:")) files.add(fileURLToPath(specifier));
        else imports.add(specifier);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
}

function importResolve(parent, specifier) {
  const key = `${parent}\0${specifier}`;
  if (!importResolutions.has(key)) {
    const resolved = execFileSync(
      process.execPath,
      [
        "--experimental-import-meta-resolve",
        "--input-type=module",
        "-e",
        "console.log(import.meta.resolve(process.argv[1], process.argv[2]))",
        specifier,
        pathToFileURL(parent).href,
      ],
      { encoding: "utf8" },
    ).trim();
    importResolutions.set(key, resolved);
  }
  return importResolutions.get(key);
}
