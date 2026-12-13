#!/usr/bin/env node
import portableRecipes from "clockgrove:portable-key-recipes";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadSettings } from "@clockgrove/assetgrove/dist/settings.js";

const portable = process.argv.includes("--portable");
let input = "";
if (portable) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const { harness } = JSON.parse(input);
  if (!Object.hasOwn(portableRecipes, harness))
    throw new Error(
      `Unknown harness "${harness}". Use one of: ${Object.keys(portableRecipes).join(", ")}.`,
    );
  const recipe = structuredClone(portableRecipes[harness]);
  // Assetgrove 0.3.10 protects only configDir in Copilot; its separate ledger needs protection too.
  const copilot = recipe.steps.find((step) => step.id === "copilot-cli.deny-read");
  if (copilot) {
    copilot.detail +=
      " Also add <stateDir> to sandbox.userPolicy.filesystem.deniedPaths to protect the spend ledger.";
    copilot.rules.sandboxDenyRead.push("<stateDir>");
  }
  console.log(JSON.stringify(recipe, null, 2));
} else {
  const recipe = JSON.parse(
    await readFile(path.resolve(".clockgrove/assetgrove-key-recipe.json"), "utf8"),
  );
  const settings = loadSettings();
  const plain = (directory) => directory.replaceAll("\\", "/").replace(/\/+$/u, "");
  const pattern = (directory) => `//${plain(directory).replace(/^\/+/u, "")}/**`;
  const replacements = Object.fromEntries([
    ...["configDir", "stateDir"].flatMap((name) => {
      const directory = settings[name];
      const token = `<${name}>`;
      return [
        [`//${token}/**`, pattern(directory)],
        [token, plain(directory)],
      ];
    }),
    ["<game>", process.cwd()],
  ]);
  const placeholders = /\/\/<(?:configDir|stateDir)>\/\*\*|<(?:configDir|stateDir|game)>/gu;
  const substitute = (value) => {
    if (typeof value === "string")
      return value.replace(placeholders, (token) => replacements[token]);
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, substitute(item)]),
      );
    return value;
  };
  console.log(JSON.stringify(substitute(recipe), null, 2));
}
