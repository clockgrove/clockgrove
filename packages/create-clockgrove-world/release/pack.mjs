#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const directory = path.resolve(import.meta.dirname, "..");
const root = path.resolve(directory, "../..");
const output = path.resolve(
  process.argv.slice(2).find((arg) => arg !== "--") ?? path.join(directory, ".release"),
);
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
  await mkdir(path.join(stage, "node_modules/@clockgrove/world-toolchain"), { recursive: true });
  const toolchain = execFileSync(
    process.execPath,
    [path.join(root, "packages/world-toolchain/release/pack.mjs"), scratch],
    { encoding: "utf8", env: packEnvironment },
  ).trim();
  await copyFile(toolchain, path.join(stage, "toolchain.tgz"));
  execFileSync("tar", [
    "-xzf",
    toolchain,
    "--strip-components=1",
    "-C",
    path.join(stage, "node_modules/@clockgrove/world-toolchain"),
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
    ["clockgrove", "../node_modules/@clockgrove/world-toolchain/bin/clockgrove.mjs"],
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
  const moduleUrls = {
    name: "assetgrove-module-urls",
    setup(builder) {
      builder.onLoad({ filter: /\.js$/ }, async ({ path: file }) => {
        if (!file.startsWith(`${assetgrove}${path.sep}`)) return undefined;
        const source = await readFile(file, "utf8");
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
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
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
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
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
    entryPoints: [path.join(assetgrove, "dist/cli/main.js")],
    outfile: path.join(assetTarget, "dist/cli/main.js"),
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    external: ["jsonc-parser"],
    platform: "node",
    format: "esm",
    target: "node24",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    plugins: [moduleUrls],
  });
  const mainBundle = path.join(assetTarget, "dist/cli/main.js");
  await writeFile(`${mainBundle}.gz`, gzipSync(await readFile(mainBundle)));
  const mainExports = Object.values(bundled.metafile.outputs).flatMap((output) => output.exports);
  await writeFile(
    mainBundle,
    `import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { gunzipSync } from "node:zlib";
const source = new URL("./main.js.gz", import.meta.url);
const hook = registerHooks({
  load(url, context, nextLoad) {
    if (url !== source.href) return nextLoad(url, context);
    return { format: "module", source: gunzipSync(readFileSync(source)).toString("utf8"), shortCircuit: true };
  },
});
let loaded;
try {
  loaded = await import(source.href);
} finally {
  hook.deregister();
}
${mainExports.map((name, index) => `const exported${index} = loaded[${JSON.stringify(name)}]; export { exported${index} as ${JSON.stringify(name)} };`).join("\n")}
`,
  );
  await writeFile(
    path.join(assetTarget, "dist/cli.js"),
    'import { main } from "./cli/main.js"; process.exitCode = await main(process.argv.slice(2));\n',
  );
  for (const name of ["skills", "policy"])
    await cp(path.join(assetgrove, name), path.join(assetTarget, name), { recursive: true });
  const assetManifest = JSON.parse(await readFile(path.join(assetgrove, "package.json"), "utf8"));
  const assetResolver = createRequire(path.join(assetgrove, "package.json"));
  assetManifest.dependencies = {};
  for (const [name, manifestPath] of [
    ["jsonc-parser", assetResolver.resolve("jsonc-parser/package.json")],
    ["colorjs.io", path.resolve(assetResolver.resolve("colorjs.io"), "../../package.json")],
  ]) {
    const dependency = path.dirname(manifestPath);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await cp(dependency, path.join(assetTarget, "node_modules", name), {
      recursive: true,
      // Runtime imports and declarations remain; source maps duplicate the shipped source.
      filter: (file) => !file.endsWith(".map"),
    });
    assetManifest.dependencies[name] = manifest.version;
  }
  assetManifest.bundledDependencies = Object.keys(assetManifest.dependencies);
  // Assetgrove's computed Color.js imports are not included in esbuild's static import graph.
  const externalImports = [
    "colorjs.io/fn",
    "colorjs.io/src/CATs.js",
    ...Object.values(bundled.metafile.outputs).flatMap((output) =>
      output.imports
        .filter(
          (entry) => entry.external && ["import-statement", "dynamic-import"].includes(entry.kind),
        )
        .map((entry) => entry.path),
    ),
  ];
  await writeFile(
    path.join(assetTarget, "dist/cli/external-imports.json"),
    `${JSON.stringify([...new Set(externalImports)].sort(), null, 2)}\n`,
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
      ...Object.values(keyRecipe.metafile.outputs).flatMap((output) => Object.keys(output.inputs)),
    ]),
  );
  const priceBundle = path.join(assetTarget, "dist/cli/prices.js");
  const priceBytes = await readFile(priceBundle);
  let assetPack;
  // Only the scaffolder's assetgrove-prices bin uses this adapter; the world's CLI includes its own prices.
  await rm(priceBundle);
  try {
    assetPack = execFileSync(
      "npm",
      ["pack", assetTarget, "--silent", "--ignore-scripts", "--pack-destination", scratch],
      { encoding: "utf8", env: packEnvironment },
    ).trim();
  } finally {
    await writeFile(priceBundle, priceBytes);
    await chmod(priceBundle, 0o755);
  }
  await copyFile(
    path.join(scratch, assetPack),
    path.join(stage, `assetgrove-${assetManifest.version}.tgz`),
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
  source.dependencies["@clockgrove/world-toolchain"] = "0.1.0";
  source.bundledDependencies = Object.keys(source.dependencies);
  source.bin = {
    "create-clockgrove-world": "bin/cli.mjs",
    "make-a-world-install": "bin/install-skill.mjs",
    assetgrove: "bin/assetgrove.mjs",
    "assetgrove-prices": "bin/assetgrove-prices.mjs",
    clockgrove: "bin/clockgrove.mjs",
  };
  source.files = [
    "bin",
    "plugin",
    "templates",
    "toolchain.tgz",
    "playwright-core.tgz",
    `assetgrove-${assetManifest.version}.tgz`,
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
