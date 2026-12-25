import type { ConfrontationDeclaration } from "@clockgrove/domain";
import { decodeCanonicalBytes } from "@clockgrove/simulator";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { CueTable, Layout, TargetPack } from "./target.js";

/** The built artifact envelope uses the existing CLI artifact format and base64 resource bytes. */
export async function loadPack(base: string): Promise<TargetPack> {
  const get = async (name: string) => {
    const response = await fetch(`${base}/${name}`);
    if (!response.ok) throw new Error(`Cannot load ${name}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
  const decoded = decodeCanonicalBytes(await get("artifact.json"));
  if (!decoded.ok) throw new Error("Expected canonical built pack artifact bytes");
  const artifact = decoded.value as {
    kind: string;
    version: number;
    artifact: unknown;
    source: {
      manifest: string;
      resources: Record<string, string>;
      media?: Record<string, { bytes: string; type?: string }>;
    };
    scenarios: { name: string; bytes: string }[];
  };
  if (!artifact || artifact.kind !== "clockgrove.pack-artifact" || artifact.version !== 1)
    throw new Error("Expected a built pack artifact");
  const bytes = (value: string) =>
    Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  const files = (encoded: Record<string, string>) =>
    Object.fromEntries(Object.entries(encoded).map(([name, value]) => [name, bytes(value)]));
  const source = {
    manifest: decodeResource(bytes(artifact.source.manifest), "manifest"),
    resources: files(artifact.source.resources),
    ...(artifact.source.media && {
      media: Object.fromEntries(
        Object.entries(artifact.source.media).map(([name, file]) => [
          name,
          { ...file, bytes: bytes(file.bytes) },
        ]),
      ),
    }),
    dependencyArtifacts: [],
  };
  const quest = artifact.scenarios.find((entry: { name: string }) => entry.name === "quest");
  if (!quest) throw new Error("Pack has no quest scenario");
  const presentation = decodeResource(await get("presentation.json"), "presentation") as {
    cues?: CueTable;
  };
  return {
    artifact: artifact.artifact,
    source,
    scenario: decodeResource(bytes(quest.bytes), "quest") as TargetPack["scenario"],
    layout: decodeResource(await get("map.json"), "map") as Layout,
    cues: presentation.cues ?? {},
    confrontations: (source.manifest as { policies: { path: string }[] }).policies.flatMap(
      ({ path }) => {
        const resource = source.resources[path]!;
        const document = decodeResource(resource, "policy") as {
          type?: string;
          policy?: { confrontations?: ConfrontationDeclaration[] };
        };
        return document.type === "clockgrove.world-behavior-policy"
          ? (document.policy?.confrontations ?? [])
          : [];
      },
    ),
  };
}
