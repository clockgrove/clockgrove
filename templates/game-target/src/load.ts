import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { CueTable, Layout, TargetPack } from "./target.js";

/** The built artifact envelope uses the existing CLI artifact format and base64 resource bytes. */
export async function loadPack(base: string): Promise<TargetPack> {
  const get = async (name: string) => {
    const response = await fetch(`${base}/${name}`);
    if (!response.ok) throw new Error(`Cannot load ${name}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
  const artifact = JSON.parse(new TextDecoder().decode(await get("artifact.json")));
  if (artifact.kind !== "clockgrove.pack-artifact" || artifact.version !== 1)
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
  };
}
