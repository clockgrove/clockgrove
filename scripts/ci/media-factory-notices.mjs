import { cpSync, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { checkLicense, componentLicenses } from "../supply-chain.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const read = (...parts) => readFileSync(path.join(...parts), "utf8");
const licence = (name) => read(root, "LICENSES", name + ".txt");

function supplemental(key, manifest) {
  const notice = key.replace(/^@/u, "").replace("/", "-").replace("@", "-") + ".LICENSE";
  const file = path.join(root, "packages/create-clockgrove/release/notices", notice);
  if (existsSync(file)) return read(file);
  if (key === "heic-decode@2.1.0")
    return read(root, "apps/media-factory/release", "heic-decode-2.1.0.LICENSE");
  if (manifest.license === "Apache-2.0") return licence("Apache-2.0");
  if (manifest.name.startsWith("@img/sharp-libvips-") && manifest.license === "LGPL-3.0-or-later")
    return licence(manifest.license);
  // These distributions give the author and licence in package.json only.
  if (
    [
      "brotli@2.2.0",
      "dfa@2.0.0",
      "standardwebhooks@1.3.0",
      "mpg123-decoder@1.0.3",
      "@wasm-audio-decoders/common@9.0.7",
      "@wasm-audio-decoders/ogg-vorbis@0.1.20",
    ].includes(key)
  )
    return licence("MIT").replace("2026 Kirk Marple", manifest.author.name ?? manifest.author);
  throw new Error(key + " has no licence text");
}

// Keep native and LGPL components in separate unmodified packages, including
// the decoders that depend on codec-parser. Bundle the JS SDKs with esbuild.
const codecs = [
  "@audio/decode-opus",
  "@audio/decode-vorbis",
  "@audio/encode-mp3",
  // Assetgrove resolves the package manifest to identify the encoder in Ogg files.
  "@audio/encode-ogg",
  "mpg123-decoder",
];
export const external = ["heic-decode", "sharp", ...codecs];

export function stageDependencies(directory, stage, published, metafile, linuxImage = false) {
  const sections = new Map();
  const hoisted = new Map();
  function add(folder) {
    const manifest = JSON.parse(read(folder, "package.json"));
    const key = manifest.name + "@" + manifest.version;
    const expression = componentLicenses(key, manifest)[0]?.expression;
    checkLicense(expression, key);
    if (!sections.has(key)) {
      const texts = readdirSync(folder, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() && /^(?:licen[sc]e|copying|notice)(?:[.-]|$)/iu.test(entry.name),
        )
        .map((entry) => entry.name)
        .sort()
        .map((name) => read(folder, name).trim())
        .filter(Boolean);
      if (!texts.length) texts.push(supplemental(key, manifest));
      if (manifest.name === "mpg123-decoder")
        texts.push(read(root, "apps/media-factory/licenses/mpg123-LICENSE.txt"));
      sections.set(key, key + " (" + expression + ")\n" + texts.join("\n"));
    }
    return manifest;
  }
  function walk(from, parent, required, optional = {}) {
    const resolve = createRequire(path.join(from, "package.json")).resolve;
    for (const name of Object.keys({ ...required, ...optional })) {
      const source = resolve
        .paths(name)
        .map((base) => path.join(base, name))
        .find((folder) => existsSync(path.join(folder, "package.json")));
      if (!source && Object.hasOwn(optional, name)) continue;
      if (!source) throw new Error("Missing dependency " + name);
      const folder = realpathSync(source);
      const manifest = add(folder);
      // npm selects native binaries on the consumer's platform, not the publisher's.
      if (from === sharp && Object.hasOwn(optional, name)) continue;
      if (hoisted.get(name) === folder) continue;
      const destination = path.join(hoisted.has(name) ? parent : stage, "node_modules", name);
      if (!hoisted.has(name)) hoisted.set(name, folder);
      cpSync(folder, destination, {
        recursive: true,
        filter: (file) => file !== path.join(folder, "node_modules"),
      });
      walk(folder, destination, manifest.dependencies, manifest.optionalDependencies);
    }
  }
  const sharp = realpathSync(path.join(directory, "node_modules/sharp"));
  published.optionalDependencies = JSON.parse(read(sharp, "package.json")).optionalDependencies;
  // The deploy runner installs the locked linux/amd64 binaries. npm consumers select their own.
  if (linuxImage)
    walk(sharp, stage, { "@img/sharp-linux-x64": true, "@img/sharp-libvips-linux-x64": true });
  const maker = realpathSync(path.join(directory, "node_modules/@clockgrove/assetgrove-make"));
  walk(directory, stage, { "heic-decode": true, sharp: true });
  walk(maker, stage, Object.fromEntries(codecs.map((name) => [name, true])));
  published.bundledDependencies = external;
  published.dependencies = Object.fromEntries(
    external.map((name) => [name, add(hoisted.get(name)).version]),
  );
  // Workspace imports can bring additional code into the executable.
  for (const output of Object.values(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (!bytesInOutput || !input.includes("node_modules/")) continue;
      let folder = path.dirname(path.resolve(directory, input));
      while (
        !existsSync(path.join(folder, "package.json")) ||
        !JSON.parse(read(folder, "package.json")).name
      ) {
        if (folder === path.dirname(folder)) throw new Error("Unknown package " + input);
        folder = path.dirname(folder);
      }
      const manifest = add(folder);
      if (manifest.license.includes("LGPL") || external.includes(manifest.name))
        throw new Error("Must remain replaceable: " + manifest.name);
    }
  }
  return [...sections.keys()]
    .sort()
    .map((key) => sections.get(key))
    .join("\n\n");
}
