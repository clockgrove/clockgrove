import type { ConfrontationDeclaration } from "@clockgrove/domain";
import { decodeResource, WITHHELD_WORDS } from "@clockgrove/world-pack-sdk";
import { decodeCanonicalBytes } from "../../../packages/simulator/src/canonical-decode.js";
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
    artifact: { contentHash: string };
    source: { manifest: string; resources: Record<string, string> };
    scenarios: { name: string; bytes: string }[];
  };
  if (!artifact || artifact.kind !== "clockgrove.pack-artifact" || artifact.version !== 1)
    throw new Error("Expected a built pack artifact");
  const bytes = (value: string) =>
    Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  const source = {
    manifest: decodeResource(bytes(artifact.source.manifest), "manifest"),
    resources: Object.fromEntries(
      Object.entries(artifact.source.resources as Record<string, string>).map(([name, value]) => [
        name,
        bytes(value),
      ]),
    ),
    // The page never has the author's media files: the pack was built with them.
    builtAs: artifact.artifact.contentHash,
    dependencyArtifacts: [],
  };
  const quest = artifact.scenarios.find((entry: { name: string }) => entry.name === "quest");
  if (!quest) throw new Error("Pack has no quest scenario");
  const presentation = decodeResource(await get("presentation.json"), "presentation") as {
    cues?: CueTable;
  };
  const layout = decodeResource(await get("map.json"), "map") as Layout;
  const things = Object.values(source.resources).flatMap((resource) => {
    const { type, entities } = decodeResource(resource, "resource") as {
      type?: string;
      entities?: { id: string; media?: { withheld?: true } }[];
    };
    return type === "clockgrove.visitor-policy" ? (entities ?? []) : [];
  });
  const withheld = new Set(things.flatMap(({ id, media }) => (media?.withheld ? [id] : [])));
  for (const entry of [...(layout.objects ?? []), ...(layout.actors ?? [])])
    if (withheld.has(entry.id) || withheld.has(entry.sourceId)) entry.withheld = WITHHELD_WORDS;
  return {
    artifact: artifact.artifact,
    source,
    scenario: decodeResource(bytes(quest.bytes), "quest") as TargetPack["scenario"],
    layout,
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
