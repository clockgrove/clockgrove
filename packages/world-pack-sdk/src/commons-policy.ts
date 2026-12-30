import { COMMONS_TENDING, type CommonsPolicy, type CommonsTending } from "@clockgrove/domain";
import { fail, isFaulty } from "./errors.js";
import { deepFreeze } from "./validation/collections.js";
import { exact, nonNegativeInteger, text } from "./validation/shape.js";

export type { CommonsPolicy } from "@clockgrove/domain";

interface CommonsSpace {
  readonly id: string;
  readonly denyEntry?: string;
  readonly exits: readonly { readonly to: string }[];
}

function list(value: unknown, path: string, nonempty = false): unknown[] {
  if (!Array.isArray(value)) fail("INVALID_POLICY", path, "expected an array");
  if (nonempty && !value.length) fail("INVALID_POLICY", path, "expected at least one entry");
  return value;
}

function unique(value: unknown, path: string, seen: Set<string>): string {
  const key = text(value, path, "INVALID_POLICY");
  if (seen.has(key)) fail("INVALID_POLICY", path, "duplicate commons key");
  seen.add(key);
  return key;
}

function names(value: unknown, path: string, nonempty: boolean): string[] {
  const seen = new Set<string>();
  return list(value, path, nonempty).map((item, i) => unique(item, `${path}[${i}]`, seen));
}

function positive(value: unknown, path: string): number {
  const number = nonNegativeInteger(value, path, "INVALID_POLICY");
  if (number < 1) fail("INVALID_POLICY", path, "expected a positive safe integer");
  return number;
}

function spaceList(
  value: unknown,
  path: string,
  spaces: ReadonlyMap<string, CommonsSpace>,
  nonempty: boolean,
): string[] {
  const ids = names(value, path, nonempty);
  ids.forEach((id, i) => {
    if (!spaces.has(id)) fail("INVALID_POLICY", `${path}[${i}]`, "expected a listed visitor space");
  });
  return ids;
}

/** Parse the optional `commons` record of a visitor policy against its parsed spaces. */
export function parseCommonsPolicy(
  value: unknown,
  path: string,
  spaces: readonly CommonsSpace[],
  entrySpaceId: string,
): CommonsPolicy {
  const record = exact(
    value,
    [
      "builderRoles",
      "residentRoles",
      "claimable",
      "lots",
      "materials",
      "recipes",
      "settings",
      "quorum",
    ],
    ["claims"],
    path,
    "INVALID_POLICY",
  );
  const byId = new Map(spaces.map((space) => [space.id, space]));
  const builderRoles = names(record.builderRoles, `${path}.builderRoles`, true);
  const residentRoles = names(record.residentRoles, `${path}.residentRoles`, true);
  const lots = spaceList(record.lots, `${path}.lots`, byId, true);
  const lotSet = new Set(lots);
  lots.forEach((id, i) => {
    const at = `${path}.lots[${i}]`;
    const lot = byId.get(id);
    if (!lot || (lot.denyEntry === undefined && !isFaulty(lot)))
      fail("INVALID_POLICY", at, "a lot must deny entry until it is built");
    if (lot.exits.length) fail("INVALID_POLICY", at, "a lot must have no exits");
    if (spaces.some((space) => space.exits.some((exit) => exit.to === id)))
      fail("INVALID_POLICY", at, "no listed space may have an exit to a lot");
  });
  const claimable = spaceList(record.claimable, `${path}.claimable`, byId, false);
  claimable.forEach((id, i) => {
    if (lotSet.has(id))
      fail("INVALID_POLICY", `${path}.claimable[${i}]`, "a claimable space cannot be a lot");
  });
  const materialIds = new Set<string>();
  const materials = list(record.materials, `${path}.materials`).map((raw, i) => {
    const at = `${path}.materials[${i}]`;
    const material = exact(raw, ["id", "name", "quantity"], [], at, "INVALID_POLICY");
    return {
      id: unique(material.id, `${at}.id`, materialIds),
      name: text(material.name, `${at}.name`, "INVALID_POLICY"),
      quantity: positive(material.quantity, `${at}.quantity`),
    };
  });
  const recipeIds = new Set<string>();
  const recipes = list(record.recipes, `${path}.recipes`).map((raw, i) => {
    const at = `${path}.recipes[${i}]`;
    const recipe = exact(raw, ["id", "name", "description", "inputs"], [], at, "INVALID_POLICY");
    const used = new Set<string>();
    return {
      id: unique(recipe.id, `${at}.id`, recipeIds),
      name: text(recipe.name, `${at}.name`, "INVALID_POLICY"),
      description: text(recipe.description, `${at}.description`, "INVALID_POLICY"),
      inputs: list(recipe.inputs, `${at}.inputs`, true).map((item, j) => {
        const loc = `${at}.inputs[${j}]`;
        const input = exact(item, ["material", "quantity"], [], loc, "INVALID_POLICY");
        const material = unique(input.material, `${loc}.material`, used);
        if (!materialIds.has(material))
          fail("INVALID_POLICY", `${loc}.material`, "expected a declared material");
        return { material, quantity: positive(input.quantity, `${loc}.quantity`) };
      }),
    };
  });
  const settingIds = new Set<string>();
  const settings = list(record.settings, `${path}.settings`).map((raw, i) => {
    const at = `${path}.settings[${i}]`;
    const setting = exact(
      raw,
      ["id", "name", "spaceId", "dayLengthMs", "options", "initial", "closedReason"],
      [],
      at,
      "INVALID_POLICY",
    );
    const id = unique(setting.id, `${at}.id`, settingIds);
    const name = text(setting.name, `${at}.name`, "INVALID_POLICY");
    const spaceId = text(setting.spaceId, `${at}.spaceId`, "INVALID_POLICY");
    if (!byId.has(spaceId))
      fail("INVALID_POLICY", `${at}.spaceId`, "expected a listed visitor space");
    if (lotSet.has(spaceId)) fail("INVALID_POLICY", `${at}.spaceId`, "a setting cannot be a lot");
    // A fresh visitor joins straight into the entry space, so it must never close.
    if (spaceId === entrySpaceId)
      fail("INVALID_POLICY", `${at}.spaceId`, "a setting cannot be the entry space");
    const dayLengthMs = positive(setting.dayLengthMs, `${at}.dayLengthMs`);
    const optionIds = new Set<string>();
    const options = list(setting.options, `${at}.options`, true).map((item, j) => {
      const loc = `${at}.options[${j}]`;
      const option = exact(
        item,
        ["id", "label", "opensAtMs", "closesAtMs"],
        [],
        loc,
        "INVALID_POLICY",
      );
      const optionId = unique(option.id, `${loc}.id`, optionIds);
      const label = text(option.label, `${loc}.label`, "INVALID_POLICY");
      const opensAtMs = nonNegativeInteger(option.opensAtMs, `${loc}.opensAtMs`, "INVALID_POLICY");
      const closesAtMs = nonNegativeInteger(
        option.closesAtMs,
        `${loc}.closesAtMs`,
        "INVALID_POLICY",
      );
      if (opensAtMs >= closesAtMs)
        fail("INVALID_POLICY", `${loc}.closesAtMs`, "expected closing after opening");
      if (closesAtMs > dayLengthMs)
        fail("INVALID_POLICY", `${loc}.closesAtMs`, "expected closing within the day");
      return { id: optionId, label, opensAtMs, closesAtMs };
    });
    const initial = text(setting.initial, `${at}.initial`, "INVALID_POLICY");
    if (!optionIds.has(initial))
      fail("INVALID_POLICY", `${at}.initial`, "expected a listed option id");
    return {
      id,
      name,
      spaceId,
      dayLengthMs,
      options,
      initial,
      closedReason: text(setting.closedReason, `${at}.closedReason`, "INVALID_POLICY"),
    };
  });
  const quorum = positive(record.quorum, `${path}.quorum`);
  if (quorum < 2) fail("INVALID_POLICY", `${path}.quorum`, "expected a quorum of at least 2");
  return deepFreeze<CommonsPolicy>({
    builderRoles,
    residentRoles,
    claimable,
    lots,
    materials,
    recipes,
    settings,
    quorum,
    ...(record.claims === undefined
      ? {}
      : { claims: parseClaims(record.claims, `${path}.claims`) }),
  });
}

function parseClaims(value: unknown, path: string): NonNullable<CommonsPolicy["claims"]> {
  const rule = exact(value, ["standing"], ["lapse"], path, "INVALID_POLICY");
  const { standing } = rule;
  if (standing !== "stays" && standing !== "clears")
    fail("INVALID_POLICY", `${path}.standing`, "expected stays or clears");
  if (rule.lapse === undefined) return { standing };
  const at = `${path}.lapse`;
  const lapse = exact(rule.lapse, ["afterMs", "warnMs", "tending"], [], at, "INVALID_POLICY");
  const afterMs = positive(lapse.afterMs, `${at}.afterMs`);
  const warnMs = positive(lapse.warnMs, `${at}.warnMs`);
  if (warnMs >= afterMs)
    fail("INVALID_POLICY", `${at}.warnMs`, "expected a warning after the claim is tended");
  const tending = names(lapse.tending, `${at}.tending`, true);
  tending.forEach((act, i) => {
    if (!(COMMONS_TENDING as readonly string[]).includes(act))
      fail("INVALID_POLICY", `${at}.tending[${i}]`, `expected ${COMMONS_TENDING.join(", ")}`);
  });
  return { standing, lapse: { afterMs, warnMs, tending: tending as CommonsTending[] } };
}
