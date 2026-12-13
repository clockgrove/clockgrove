#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadSettings } from "@clockgrove/assetgrove/dist/settings.js";

const portable = process.argv.includes("--portable");
const settings = loadSettings();
let input = "";
if (portable) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
} else input = await readFile(path.resolve(".clockgrove/assetgrove-key-recipe.json"), "utf8");
const recipe = JSON.parse(input);
const plain = (directory) => directory.replaceAll("\\", "/").replace(/\/+$/u, "");
const pattern = (directory) => `//${plain(directory).replace(/^\/+/u, "")}/**`;
const replacements = [
  ...["configDir", "stateDir"].flatMap((name) => {
    const directory = settings[name];
    const token = `<${name}>`;
    return portable
      ? [
          [pattern(directory), `//${token}/**`],
          [plain(directory), token],
          [directory, token],
        ]
      : [
          [`//${token}/**`, pattern(directory)],
          [token, plain(directory)],
        ];
  }),
  ...(portable ? [] : [["<game>", process.cwd()]]),
].sort(([left], [right]) => right.length - left.length);
const substitute = (value) => {
  if (typeof value === "string") {
    for (const [from, to] of replacements) value = value.replaceAll(from, to);
    return value;
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item)]));
  return value;
};
console.log(JSON.stringify(substitute(recipe), null, 2));
