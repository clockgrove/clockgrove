#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { build } from "esbuild";
import { deployDigest } from "../../../scripts/ci/deploy-digest.mjs";
import { SCENE_PROTOCOL_VERSION } from "../../contracts/src/scene-versions.ts";

import { stageLocalWorld } from "./local-world.mjs";

const directory = path.resolve(import.meta.dirname, "..");
const directoryOfPackage = directory;
const root = path.resolve(directory, "../..");
const output = path.resolve(
  process.argv.slice(2).find((arg) => arg !== "--") ?? path.join(directory, ".release"),
);
const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "world-toolchain-pack-"));
try {
  const stage = path.join(scratch, "package");
  await mkdir(path.join(stage, "bin"), { recursive: true });
  await mkdir(path.join(stage, "web"), { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const inputs = new Set();
  await stageLocalWorld(root, scratch, stage, inputs);
  const buildNode = (/** @type {string} */ entry, /** @type {string} */ output) =>
    build({
      entryPoints: [path.join(directory, entry)],
      outfile: path.join(stage, output),
      absWorkingDir: root,
      metafile: true,
      bundle: true,
      minify: true,
      platform: "node",
      // Conformance progress belongs on stderr. The CLI writes one JSON envelope to stdout.
      define: { CLOCKGROVE_STANDALONE: "true", "console.info": "console.error" },
      format: "esm",
      target: "node24",
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
    });
  const built = await buildNode("src/clockgrove.mjs", "bin/clockgrove.mjs");
  // fontkit's Unicode tables are read relative to the bundled module.
  const trie = createRequire(import.meta.resolve("fontkit")).resolve(
    "unicode-properties/data.trie",
  );
  for (const dir of ["bin", "bin/local"]) {
    await mkdir(path.join(stage, dir), { recursive: true });
    await copyFile(trie, path.join(stage, dir, "data.trie"));
  }
  const play = await buildNode("src/play.ts", "bin/play.mjs");
  await copyFile(path.join(directory, "src/play-api.d.ts"), path.join(stage, "bin/play.d.ts"));
  const web = await build({
    entryPoints: [path.join(directory, "src/web.mjs")],
    outfile: path.join(stage, "bin/web.mjs"),
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    // Not minified: an uncaught refusal prints the source line it came from.
    platform: "node",
    format: "esm",
    target: "node24",
  });
  const worker = await build({
    entryPoints: [path.join(root, "packages/simulator/cli/worker.ts")],
    outfile: path.join(stage, "bin/worker.mjs"),
    absWorkingDir: root,
    metafile: true,
    bundle: true,
    minify: true,
    platform: "browser",
    format: "esm",
    target: "es2024",
  });
  for (const output of [built, play, web, worker].flatMap(({ metafile }) =>
    Object.values(metafile.outputs),
  ))
    for (const [name, contribution] of Object.entries(output.inputs))
      if (contribution.bytesInOutput > 0) inputs.add(name);
  for (const mode of ["production", "test"]) {
    const browser = await build({
      entryPoints: [path.join(root, "templates/game-target/src/main.ts")],
      outfile: path.join(stage, "web", `${mode}.js`),
      absWorkingDir: root,
      metafile: true,
      bundle: true,
      minifyWhitespace: true,
      minifySyntax: true,
      platform: "browser",
      format: "esm",
      target: "es2024",
      define: { TEST_BUILD: String(mode === "test") },
    });
    for (const output of Object.values(browser.metafile.outputs))
      for (const [name, contribution] of Object.entries(output.inputs))
        if (contribution.bytesInOutput > 0) inputs.add(name);
  }
  await copyFile(
    path.join(root, "templates/game-target/index.html"),
    path.join(stage, "web/index.html"),
  );
  await cp(path.join(root, "worlds/fixture/reference"), path.join(stage, "examples/reference"), {
    recursive: true,
  });
  const fixture = path.join(stage, "examples/fixture");
  await cp(path.join(root, "worlds/fixture/resources"), path.join(fixture, "resources"), {
    recursive: true,
  });
  for (const name of ["manifest.json", "README.md"])
    await copyFile(path.join(root, "worlds/fixture", name), path.join(fixture, name));
  // worlds/fixture has no runtime.json: the runtime tests read that path for its bindings. Ship the
  // local model routes and approver the reference example uses.
  await copyFile(
    path.join(root, "worlds/fixture/reference/runtime.json"),
    path.join(fixture, "runtime.json"),
  );
  await copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
  await copyFile(path.join(directory, "README.md"), path.join(stage, "README.md"));
  await copyFile(path.join(directory, "lighthouse.png"), path.join(stage, "lighthouse.png"));
  const published = Object.fromEntries(
    [
      "name",
      "version",
      "license",
      "type",
      "description",
      "engines",
      "keywords",
      "author",
      "homepage",
      "bugs",
      "repository",
    ].map((key) => [key, manifest[key]]),
  );
  const { devDependencies } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  // Offline scaffolds cannot resolve registry packages when creating their npm lock.
  const peerDependencies = { wrangler: devDependencies.wrangler };
  Object.assign(published, {
    peerDependencies,
    peerDependenciesMeta: Object.fromEntries(
      Object.keys(peerDependencies).map((name) => [name, { optional: true }]),
    ),
    bin: { clockgrove: "./bin/clockgrove.mjs", "clockgrove-web": "./bin/web.mjs" },
    exports: {
      "./package.json": "./package.json",
      "./clockgrove": "./bin/clockgrove.mjs",
      "./play": { types: "./bin/play.d.ts", import: "./bin/play.mjs" },
      "./web": "./bin/web.mjs",
    },
    clockgroveRevision: revision,
    clockgroveMediaVersion: JSON.parse(
      await readFile(path.join(root, "apps/media-factory/package.json"), "utf8"),
    ).version,
    clockgroveDeployDigest: await deployDigest(root, revision),
    clockgroveProtocolVersion: SCENE_PROTOCOL_VERSION,
    files: [
      "bin",
      "db/migrations",
      "db/schema",
      "examples/reference",
      "examples/fixture",
      "web",
      "lighthouse.png",
      "THIRD_PARTY_NOTICES.txt",
    ],
  });
  await writeFile(path.join(stage, "THIRD_PARTY_NOTICES.txt"), await notices(inputs));
  await writeFile(path.join(stage, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
  for (const name of ["clockgrove.mjs", "web.mjs"])
    await chmod(path.join(stage, "bin", name), 0o755);
  await mkdir(output, { recursive: true });
  const packed = JSON.parse(
    execFileSync(
      "npm",
      [
        "pack",
        stage,
        "--json",
        "--ignore-scripts",
        "--pack-destination",
        output,
        "--cache",
        path.join(scratch, "cache"),
      ],
      { cwd: scratch, encoding: "utf8" },
    ),
  );
  const tarball = path.join(output, packed[0].filename);
  const digest = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex");
  await writeFile(`${tarball}.sha256`, `${digest}  ${path.basename(tarball)}\n`);
  console.log(tarball);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

async function notices(inputs) {
  const packages = new Map();
  const visited = new Set();
  for (const input of inputs) {
    if (!input.includes("node_modules/")) continue;
    let directory = path.dirname(path.resolve(root, input));
    while (directory !== path.dirname(directory) && !visited.has(directory)) {
      visited.add(directory);
      try {
        const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
        if (manifest.name) {
          packages.set(directory, manifest);
          break;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      directory = path.dirname(directory);
    }
  }
  const sections = [
    `PostgreSQL English stopwords in packages/simulator/src/scenario/memory-answers.ts\nCopyright 1996-2026 PostgreSQL Global Development Group\nCopyright 1994 The Regents of the University of California\n${await readFile(path.join(root, "LICENSES/PostgreSQL.txt"), "utf8")}`,
  ];
  for (const [directory, manifest] of [...packages].sort((a, b) =>
    a[1].name.localeCompare(b[1].name),
  )) {
    const files = (await readdir(directory)).filter((name) =>
      /^(?:licen[sc]e|copying|notice)(?:[.-]|$)/iu.test(name),
    );
    // These fontkit dependencies give the MIT licence and author only in package.json.
    const key = manifest.name + "@" + manifest.version;
    if (
      !files.length &&
      ["brotli@2.2.0", "dfa@2.0.0"].includes(key) &&
      manifest.license === "MIT"
    ) {
      const mit = await readFile(path.join(root, "LICENSES/MIT.txt"), "utf8");
      sections.push(key + " (MIT)\n" + mit.replace("2026 Kirk Marple", manifest.author));
      continue;
    }
    if (!files.length && manifest.name === "snowball-stemmers" && manifest.version === "0.6.0") {
      sections.push(
        `${manifest.name}@${manifest.version} (upstream BSD-3-Clause; npm metadata declares ISC)\n${await readFile(path.join(directoryOfPackage, "release/notices/snowball-stemmers-0.6.0.LICENSE"), "utf8")}`,
      );
      continue;
    }
    // These packages ship their MIT notices at the end of their READMEs.
    if (!files.length && ["pg-types", "pgpass"].includes(manifest.name)) {
      const readme = await readFile(path.join(directory, "README.md"), "utf8");
      const notice = readme.split(/^## license$/imu)[1];
      if (notice?.includes("Copyright") && notice.includes("Permission is hereby granted")) {
        sections.push(`${manifest.name}@${manifest.version} (${manifest.license})\n${notice}`);
        continue;
      }
    }
    if (
      !files.length &&
      manifest.license === "Apache-2.0" &&
      ["@ai-sdk/provider-utils", "drizzle-orm"].includes(manifest.name)
    ) {
      sections.push(
        `${manifest.name}@${manifest.version} (Apache-2.0)\n${await readFile(path.join(root, "LICENSES/Apache-2.0.txt"), "utf8")}`,
      );
      continue;
    }
    if (!files.length) throw new Error(`Bundled dependency ${manifest.name} has no licence notice`);
    const texts = await Promise.all(
      files
        .sort()
        .map(async (name) => `${name}\n${await readFile(path.join(directory, name), "utf8")}`),
    );
    sections.push(
      `${manifest.name}@${manifest.version} (${manifest.license ?? "see notice"})\n${texts.join("\n")}`,
    );
  }
  return `${sections.join("\n\n")}\n`;
}
