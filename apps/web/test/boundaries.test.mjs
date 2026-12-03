import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { assertBrowserSource, assertProjectionContracts } from "../../../tools/web-boundaries.mjs";

// `pnpm check` runs tools/web-boundaries.mjs with plain-import negatives; these cover the forms it does not.
const sourceFile = fileURLToPath(new URL("../src/negative.ts", import.meta.url));
const directory = new URL("../../../packages/contracts/src/", import.meta.url);
const contracts = Object.fromEntries(
  await Promise.all(
    (await readdir(directory))
      // Only the files the mutations below touch and the projection rules read; `pnpm check` passes
      // every contract file.
      .filter((name) => /^(?:browser-protocol|scene-[\w-]+)\.ts$/u.test(name))
      .sort()
      .map(async (name) => [name, await readFile(new URL(name, directory), "utf8")]),
  ),
);
/** The contract sources with the first file that contains `pattern` changed there. */
function replaced(pattern, replacement) {
  const name = Object.keys(contracts).find((file) =>
    typeof pattern === "string" ? contracts[file].includes(pattern) : pattern.test(contracts[file]),
  );
  if (name === undefined) throw new Error(`not in the contracts: ${pattern}`);
  return { ...contracts, [name]: contracts[name].replace(pattern, replacement) };
}

it("rejects private type-only and import-equals references", () => {
  expect(() =>
    assertBrowserSource('type Private = import("@clockgrove/persistence").Private;', sourceFile),
  ).toThrow();
  expect(() =>
    assertBrowserSource('import Private = require("@clockgrove/runtime");', sourceFile),
  ).toThrow();
});

it("confines Three.js to its renderer and permits only the required server and transient state libraries", () => {
  const rendererFile = fileURLToPath(new URL("../src/renderer.ts", import.meta.url));
  expect(() => assertBrowserSource('import * as THREE from "three";', rendererFile)).toThrow();
  expect(() => assertBrowserSource('import * as THREE from "three";', sourceFile)).toThrow();
  expect(() => assertBrowserSource('import Phaser from "phaser";', rendererFile)).toThrow();
  expect(() =>
    assertBrowserSource('import * as THREE from "three/webgpu";', rendererFile),
  ).not.toThrow();
  expect(() =>
    assertBrowserSource('import { applyScenePatch } from "@clockgrove/client";', rendererFile),
  ).not.toThrow();
  expect(() =>
    assertBrowserSource(
      'import { bloom } from "three/addons/tsl/display/BloomNode.js";',
      rendererFile,
    ),
  ).not.toThrow();
  expect(() =>
    assertBrowserSource(
      'import { bloom } from "three/addons/tsl/display/BloomNode.js";',
      sourceFile,
    ),
  ).toThrow();
  expect(() =>
    assertBrowserSource('import { QueryClient } from "@tanstack/react-query";', sourceFile),
  ).not.toThrow();
  expect(() => assertBrowserSource('import { create } from "zustand";', sourceFile)).not.toThrow();
  expect(() =>
    assertBrowserSource('import internal from "three/src/core/Object3D.js";', rendererFile),
  ).toThrow();
  expect(() =>
    assertBrowserSource('import internal from "zustand/middleware";', sourceFile),
  ).toThrow();
});

it("keeps renderer SDK types and its renderer out of the headless 3D adapter fixture's whole program", () => {
  // Rooted at the fixture with no ambient type packages, a global `THREE.` reference in it fails to
  // resolve, and any import or type reference that reaches Three.js or the renderer joins the program.
  // The files it imports are type-checked by `tsc` in `pnpm check`, also without ambient Three types.
  const directory = fileURLToPath(new URL("..", import.meta.url));
  const tsconfig = ts.readConfigFile(`${directory}tsconfig.json`, ts.sys.readFile).config;
  const { options } = ts.parseJsonConfigFileContent(tsconfig, ts.sys, directory);
  const fixture = `${directory}test/headless-3d-adapter.ts`;
  const program = ts.createProgram([fixture], { ...options, types: [] });
  const source = program.getSourceFile(fixture);
  expect(
    [
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(source),
      ...program.getSemanticDiagnostics(source),
    ].map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")),
  ).toEqual([]);
  expect(
    program
      .getSourceFiles()
      .map(({ fileName }) => fileName)
      .filter((file) =>
        /\/node_modules\/(?:phaser|three|@types\/three)\/|\/src\/renderer\.ts$/u.test(file),
      ),
  ).toEqual([]);
});

/** Adds a private field to an interface's declaration, after any `extends` clause. */
function widened(name, field = "privateData") {
  return replaced(
    new RegExp(`(export interface ${name}(?: extends \\w+)? \\{)`),
    `$1 readonly ${field}: string;`,
  );
}
const violated = (name) => `${name}: shared projection field/type exclusion violated`;

it("closes every projection group to an added field, a private type and a widened union", () => {
  expect(() => assertProjectionContracts(contracts)).not.toThrow();
  for (const [mutated, error] of [
    // Renderer-neutral observation by a field; selection state and history by name (after `extends`).
    [
      replaced(
        "readonly rainIntensity: number;",
        "readonly rainIntensity: number; readonly privateData: string;",
      ),
      violated("LivingWeather"),
    ],
    [widened("SelectionPhysical"), violated("SelectionPhysical")],
    [widened("SelectionHistory"), violated("SelectionHistory")],
    // Recorded Why: an added field, and a trusted type behind a permitted field name.
    [widened("PublicDecisionTrace"), violated("PublicDecisionTrace")],
    [
      replaced("readonly traces: PublicDecisionEvidence;", "readonly traces: CausalCommandView;"),
      violated("RecordedWhy"),
    ],
    [
      replaced("readonly description: string;", "readonly description: ExecutionContext;"),
      violated("SceneEntity"),
    ],
    // Observer world directory: authority behind an added field.
    [widened("WorldDirectoryEntry", "grants"), violated("WorldDirectoryEntry")],
    [
      replaced('| "freshness";', '| "freshness" | string;'),
      "PublicRoutineFeatureName: arbitrary public vocabulary",
    ],
  ])
    expect(() => assertProjectionContracts(mutated)).toThrow(error);
});

it("pins every scene contract file, including augmentations, namespaces and new types or files", () => {
  const augmentation =
    'declare module "./scene-protocol.js" { interface SceneProjection { readonly privateData: string; } }';
  const appended = (name, source) => ({
    ...contracts,
    [name]: `${contracts[name] ?? ""}\n${source}`,
  });
  for (const [mutated, error] of [
    [
      replaced(
        "readonly audienceHash: string;",
        "readonly audienceHash: string; readonly privateData: string;",
      ),
      "successor scene vocabulary changed",
    ],
    [
      appended("browser-protocol.ts", augmentation),
      "browser-protocol.ts: contract module augmentation",
    ],
    [
      appended(
        "scene-protocol.ts",
        "export namespace SceneProjection { export const privateData = 1; }",
      ),
      "scene-protocol.ts: contract module augmentation or namespace",
    ],
    [
      appended("scene-protocol.ts", "export type ScenePrivate = Record<string, unknown>;"),
      "vocabulary changed",
    ],
    [
      appended("scene-private.ts", "export interface ScenePrivate { readonly secret: string; }"),
      "vocabulary changed",
    ],
  ])
    expect(() => assertProjectionContracts(mutated)).toThrow(error);
  expect(() =>
    assertBrowserSource(
      augmentation.replace("./scene-protocol.js", "@clockgrove/contracts"),
      sourceFile,
    ),
  ).toThrow("module augmentation forbidden");
});
