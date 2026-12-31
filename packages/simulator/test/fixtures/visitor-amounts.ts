import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import {
  type FixtureSource,
  sha256Hex,
} from "./lamp-hall.js";
/** Puts a resource in the pack, and its hash in the manifest. */
export async function putResource(
  { manifest, resources }: FixtureSource,
  list: "archetypes" | "policies",
  path: string,
  value: object,
) {
  const bytes = encodeResource(value);
  resources[path] = bytes;
  manifest[list].find((entry: { path: string }) => entry.path === path).sha256 =
    await sha256Hex(bytes);
}

/** Makes things of the lighthouse amounts, each a stack of units of a kind of its own. */
export async function comeInAmounts(
  source: FixtureSource,
  stacks: Readonly<
    Record<
      string,
      readonly [
        kind: string,
        quantity: number,
        option?: number | { lowAt: number; low: string; out: string },
      ]
    >
  >,
  recipes?: readonly object[],
  clashes?: readonly object[],
) {
  const edit = (list: "archetypes" | "policies", path: string, change: object) =>
    putResource(source, list, path, {
      ...(decodeResource(source.resources[path]!, path) as object),
      ...change,
    });
  const type = "clockgrove.resource";
  for (const [name, [kind, quantity, option]] of Object.entries(stacks)) {
    const path = `archetypes/${name}.json`;
    const { components } = decodeResource(source.resources[path]!, path) as { components: object };
    const resource = {
      type,
      version: 1,
      state: {
        kind,
        quantity,
        ...(typeof option === "number" && { capacity: option }),
        ...(typeof option === "object" && { lightNotices: option }),
      },
    };
    await edit("archetypes", path, { components: { ...components, [type]: resource } });
  }
  const path = "policies/behavior.json";
  const { policy } = decodeResource(source.resources[path]!, path) as { policy: object };
  const kinds = Object.entries(stacks)
    .filter(([, [kind]]) => kind !== "food" && kind !== "water")
    .map(([archetype, [kind]]) => ({
      kind,
      one: kind,
      many: `${kind}s`,
      mass: 10,
      splits: true,
      archetypeId: `beacon.${archetype}-kind@1`,
    }));
  if (!kinds.length) return;
  await edit("policies", path, {
    policy: {
      ...policy,
      trading: { schemaVersion: 1 },
      amounts: {
        schemaVersion: 1,
        kinds,
        ...(clashes && { clashes }),
        ...(recipes && { recipes }),
      },
    },
  });
}
