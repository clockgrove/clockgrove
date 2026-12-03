// What the published @clockgrove/client may hold, shared by pack.mjs, verify.mjs and check.mjs.

export const PACKAGE_NAME = "@clockgrove/client";

/** Each module specifier a JavaScript file or declaration imports or re-exports. */
export function importSpecifiers(text) {
  const pattern =
    /^\s*(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)\s+from\s+"([^"]+)"|^\s*import\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/gmu;
  return [...text.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3]);
}

/** Engine contracts that must never be published (issue 668: the engine's internal contracts stay
 * private). Named by their contracts module, as the build places them under dist/protocol/. */
export const ENGINE_CONTRACTS = [
  "actor-address",
  "asset-manifest",
  "asset-style-profile",
  "audio-asset",
  "changesets",
  "cognition",
  "cognitive-events",
  "conformance",
  "execution-context",
  "graph",
  "ingestion",
  "journal-records",
  "material",
  "model-asset",
  "protocol",
  "purchases",
  "trusted",
  "usage-admission",
  "usage-forwarding",
];
