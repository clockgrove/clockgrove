import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { CarryingMap, VisitorMap } from "@clockgrove/kernel";
import type { RuntimeScope } from "../types.js";
import * as list from "./families.list.js";
import type {
  ActsRead,
  Look,
  LookFamilies,
  LookFamily,
  LookFields,
  LookReads,
  MapSight,
  OpenAct,
  Ordered,
  SightedRead,
  Standing,
} from "./family.js";
import { recognisedLook } from "./people.js";

// Every file in families/, as scripts/source-lists.mjs lists them.
const listed: {
  readonly [K in keyof LookFamilies as `${K}LookFamily`]: LookFamily<K>;
} = list;

export const lookFamilies: readonly LookFamily[] = Object.values<LookFamily>(listed).sort((a, b) =>
  a.id < b.id ? -1 : 1,
);

/** Every family's parts of one sort, by order; those with the same order go by family id. */
const inOrder = <Part extends Ordered>(partsOf: (family: LookFamily) => readonly Part[]) =>
  lookFamilies.flatMap(partsOf).sort((a, b) => a.order - b.order);

const mapParts = inOrder(({ map }) => (map ? [map] : []));
const lookParts = inOrder(({ looks }) => looks ?? []);

/** The pack's map as one persona sees it. */
export const seenMap = (installed: VisitorMap, sight: MapSight): CarryingMap =>
  mapParts.reduce((map, part) => part.see(map, sight), installed);

/** The things a look must be able to name wherever they are, besides those in view. */
export const glancedThings = (standing: Standing): readonly string[] =>
  lookFamilies.flatMap(({ glanced }) => glanced?.(standing) ?? []);

/** Everything the families add to a look, in the order clients see it. */
export async function lookFields(
  input: Look & { readonly play: boolean; readonly history?: Parameters<typeof recognisedLook>[1] },
  targets?: readonly string[],
): Promise<Partial<LookFields> & { readonly introductions?: readonly string[] }> {
  const look = targets ? input : await recognisedLook(input, input.history);
  const fields: Partial<LookFields> = {};
  const { watching, play } = look;
  for (const part of lookParts) {
    if ((!play && part.playOnly) || (watching && part.playerOnly)) continue;
    if (targets) {
      if (part.targets) Object.assign(fields, await part.targets(look, targets));
    } else Object.assign(fields, await part.show(look));
  }
  return look.introductions ? { ...fields, introductions: [...look.introductions] } : fields;
}

/** The acts this world has for one visitor beside those a look lists. */
export const openActs = async (world: ActsRead): Promise<readonly OpenAct[]> =>
  (await Promise.all(lookFamilies.map(({ acts }) => acts?.(world) ?? []))).flat();

/** The families' own reads, as a place's owner answers them. */
export type OwnerReads = {
  readonly [Name in keyof LookReads]: LookReads[Name] extends (...asked: infer Asked) => infer A
    ? (scope: RuntimeScope, context: TrustedExecutionContext, ...asked: Asked) => A
    : never;
};

/** Each family's reads by name, from the world as `sighted` reads it for one visitor. */
export function ownerReads(
  sighted: (
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    name: string,
    stored?: SightedRead["stored"],
  ) => Promise<SightedRead>,
): OwnerReads {
  const reads: Record<string, unknown> = {};
  for (const { reads: given = {} } of lookFamilies)
    for (const [name, answer] of Object.entries(given)) {
      if (name in reads) throw new Error(`Two families of a look give ${name}`);
      if (typeof answer !== "function") {
        reads[name] = async (
          scope: RuntimeScope,
          context: TrustedExecutionContext,
          stored: SightedRead["stored"],
        ) => answer.at(await sighted(scope, context, name, stored));
        continue;
      }
      const answered = answer as (read: SightedRead, ...asked: unknown[]) => unknown;
      reads[name] = async (
        scope: RuntimeScope,
        context: TrustedExecutionContext,
        ...asked: unknown[]
      ) => answered(await sighted(scope, context, name), ...asked);
    }
  return reads as OwnerReads;
}
