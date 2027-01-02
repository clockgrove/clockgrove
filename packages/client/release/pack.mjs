#!/usr/bin/env node
// Builds the publishable @clockgrove/client tarball: node packages/client/release/pack.mjs [out-dir]
//
// The client sources and every contracts module that packages/contracts/src/client.ts reaches are
// copied into a staging tree, the one `@clockgrove/contracts/client` specifier is rewritten to the
// staged copy, and the repository's TypeScript compiles it to JavaScript and declarations. The
// tarball carries that build, the npm README, the licence, a manifest with no dependencies and,
// byte for byte, the realtime-projection golden snapshot and patch the contract tests check.
// Prints the tarball path; `<tarball>.sha256` beside it holds its checksum.
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { allowedImport, importSpecifiers, npm, RUNNER, tsc } from "./rules.mjs";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(packageDir, "../..");
const contractsSource = join(root, "packages/contracts/src");
const protocolSpecifier = "@clockgrove/contracts/client";
const goldenSource = join(root, "packages/contracts/test/fixtures/realtime-projection");
const GOLDEN = ["snapshot.golden.json", "patch.golden.json"].map(
  (name) => `golden/realtime-projection/${name}`,
);
/** The source manifest fields the published manifest keeps; nothing else is copied. */
const PUBLISHED_FIELDS = [
  "name",
  "version",
  "description",
  "keywords",
  "author",
  "license",
  "repository",
  "homepage",
  "bugs",
  "engines",
  "type",
];

const outDir = resolve(process.argv[2] ?? join(packageDir, ".release"));
const work = await mkdtemp(join(tmpdir(), "clockgrove-client-pack-"));
try {
  console.log(await pack(work));
} finally {
  await rm(work, { recursive: true, force: true });
}

async function pack(work) {
  const source = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"])
    if (Object.keys(source[field] ?? {}).length > 0)
      throw new Error(`@clockgrove/client must have no ${field}; it carries the protocol built in`);
  const stage = join(work, "stage", "src");
  const target = join(work, "package");
  await mkdir(join(stage, "protocol"), { recursive: true });

  for (const name of await readdir(join(packageDir, "src"))) {
    if (!name.endsWith(".ts")) continue;
    const text = await readFile(join(packageDir, "src", name), "utf8");
    await writeFile(
      join(stage, name),
      text.replaceAll(`"${protocolSpecifier}"`, '"./protocol/client.js"'),
    );
  }
  for (const file of await closure(join(contractsSource, "client.ts"))) {
    const to = join(stage, "protocol", relative(contractsSource, file));
    await mkdir(dirname(to), { recursive: true });
    await copyFile(file, to);
  }

  await writeFile(join(work, "stage", "package.json"), '{ "type": "module" }\n');
  await writeFile(
    join(work, "stage", "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: false,
        declaration: true,
        declarationMap: false,
        sourceMap: false,
        // Keep the shared browser and Node 24 build independent of the engine’s target.
        target: "ES2024",
        lib: ["ES2024", "DOM"],
        types: [],
        paths: {},
        rootDir: "src",
        outDir: join(target, "dist"),
      },
      include: ["src/**/*.ts"],
    }),
  );
  // The repository's own compiler, the one `pnpm check` runs. The JavaScript is built without
  // comments, which are notes for the engine's developers; the declarations keep their API docs.
  const project = join(work, "stage", "tsconfig.json");
  tsc(["--project", project, "--declaration", "false", "--removeComments"]);
  tsc(["--project", project, "--emitDeclarationOnly"]);
  // Node 24 can require the same synchronous ESM graph, keeping class identities intact.
  await writeFile(join(target, "dist/index.cjs"), 'module.exports = require("./index.js");\n');
  await writeFile(join(target, "dist/index.d.cts"), 'export * from "./index.js";\n');
  await build({
    absWorkingDir: join(packageDir, "conformance"),
    entryPoints: ["main.ts"],
    outfile: join(target, RUNNER),
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node24",
    banner: { js: "#!/usr/bin/env node" },
    plugins: [
      {
        name: "published-scenarios",
        setup(builder) {
          builder.onLoad({ filter: /[/\\]scenarios\.json$/ }, async ({ path }) => {
            const suite = JSON.parse(await readFile(path, "utf8"));
            // The recording provenance names a repository fixture path.
            delete suite.source;
            return { contents: JSON.stringify(suite), loader: "json" };
          });
        },
      },
    ],
  });
  await checkImports(target);

  const manifest = Object.fromEntries(
    PUBLISHED_FIELDS.filter((field) => source[field] !== undefined).map((field) => [
      field,
      source[field],
    ]),
  );
  Object.assign(manifest, {
    bin: { "clockgrove-conformance": RUNNER },
    sideEffects: false,
    types: "./dist/index.d.ts",
    exports: {
      ".": {
        import: { types: "./dist/index.d.ts", default: "./dist/index.js" },
        require: { types: "./dist/index.d.cts", default: "./dist/index.cjs" },
      },
      ...Object.fromEntries(GOLDEN.map((path) => [`./${path}`, `./${path}`])),
    },
    files: ["dist", "golden"],
  });
  await writeFile(join(target, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await copyFile(join(packageDir, "release", "README.md"), join(target, "README.md"));
  await copyFile(join(root, "LICENSE"), join(target, "LICENSE"));
  await mkdir(join(target, "golden/realtime-projection"), { recursive: true });
  for (const path of GOLDEN) await copyFile(join(goldenSource, basename(path)), join(target, path));

  await mkdir(outDir, { recursive: true });
  const [packed] = JSON.parse(
    npm(["pack", target, "--json", "--pack-destination", outDir], { scratch: work, cwd: work }),
  );
  const tarball = join(outDir, packed.filename);
  const digest = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex");
  await writeFile(`${tarball}.sha256`, `${digest}  ${basename(tarball)}\n`);
  return tarball;
}

/** The contracts files `entry` reaches through relative imports, `entry` included. */
async function closure(entry) {
  const seen = new Set();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, specifier] of (await readFile(file, "utf8")).matchAll(
      /\bfrom\s+"(\.{1,2}\/[^"]+)"/gu,
    ))
      pending.push(resolve(dirname(file), specifier.replace(/\.js$/u, ".ts")));
  }
  return [...seen].sort();
}

async function checkImports(target) {
  const directory = join(target, "dist");
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(target, file).split(sep).join("/");
    for (const specifier of importSpecifiers(await readFile(file, "utf8")))
      if (!allowedImport(path, specifier)) throw new Error(`${path} imports "${specifier}"`);
  }
}
