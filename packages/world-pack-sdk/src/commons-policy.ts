import {
  COMMONS_TENDING,
  type CommonsPolicy,
  type CommonsTending,
  type CommonsTerms,
  type CommonsVoter,
  type OptionEffect,
} from "@clockgrove/domain";
import {
  fail,
  isFaulty,
  type KnownIds,
  type Report,
  readEach,
  readTogether,
  writtenIds,
} from "./errors.js";
import { deepFreeze } from "./validation/collections.js";
import { exact, isRecord, nonNegativeInteger, text } from "./validation/shape.js";

export type { CommonsPolicy, CommonsTerms } from "@clockgrove/domain";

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
  return readEach(list(value, path, nonempty), (item, i) => unique(item, `${path}[${i}]`, seen));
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
): string[] {
  const seen = new Set<string>();
  return readEach(list(value, path), (item, i) => {
    const id = unique(item, `${path}[${i}]`, seen);
    if (!spaces.has(id)) fail("INVALID_POLICY", `${path}[${i}]`, "expected a listed visitor space");
    return id;
  });
}

/** Parse the optional `commons` record of a visitor policy against its parsed spaces. */
export function parseCommonsPolicy(
  value: unknown,
  path: string,
  spaces: readonly CommonsSpace[],
  entrySpaceId: string,
  entityIds?: KnownIds,
): CommonsPolicy {
  return deepFreeze(
    readTogether<CommonsPolicy>((attempt, report) => {
      const record = exact(
        value,
        [],
        [
          "claims",
          "builderRoles",
          "residentRoles",
          "claimable",
          "lots",
          "materials",
          "recipes",
          "settings",
          "voters",
          "postingId",
          "quorum",
          "terms",
          "votingMs",
          "cooldownMs",
        ],
        path,
        "INVALID_POLICY",
        report,
      );
      const field = <T>(key: string, read: (value: unknown, at: string) => T) =>
        attempt(() => read(record[key], `${path}.${key}`));
      const collection = <T>(key: string, read: (value: unknown, at: string) => T[]) =>
        record[key] === undefined ? [] : field(key, read);
      const each = <T>(key: string, read: (item: unknown, at: string) => T) =>
        collection(key, (value, from) =>
          readEach(list(value, from), (item, i) => read(item, `${from}[${i}]`)),
        );
      const byId = new Map(spaces.map((space) => [space.id, space]));
      const roles = (key: string) =>
        record[key] === undefined
          ? ["world-member"]
          : field(key, (value, at) => names(value, at, true));
      const builderRoles = roles("builderRoles");
      const residentRoles = roles("residentRoles");
      const lots = collection("lots", (value, at) => spaceList(value, at, byId));
      const lotSet = new Set(lots);
      lots?.forEach((id, i) => {
        const at = `${path}.lots[${i}]`;
        const lot = byId.get(id);
        if (!lot || (lot.denyEntry === undefined && !isFaulty(lot)))
          report("INVALID_POLICY", at, "a lot must deny entry until it is built");
        if (lot?.exits.length) report("INVALID_POLICY", at, "a lot must have no exits");
        if (spaces.some((space) => space.exits.some((exit) => exit.to === id)))
          report("INVALID_POLICY", at, "no listed space may have an exit to a lot");
      });
      const claimable = collection("claimable", (value, at) => spaceList(value, at, byId));
      claimable?.forEach((id, i) => {
        if (lotSet.has(id))
          report("INVALID_POLICY", `${path}.claimable[${i}]`, "a claimable space cannot be a lot");
      });
      if (claimable?.length === 0 && (lots?.length || record.claims !== undefined))
        report(
          "INVALID_POLICY",
          `${path}.claimable`,
          "lots and claim rules need a claimable space",
        );
      const materialIds = new Set<string>();
      const materials = each("materials", (raw, at) => readMaterial(raw, at, materialIds));
      const recipeIds = new Set<string>();
      const known = materials ? materialIds : writtenIds(record.materials);
      const recipes = each("recipes", (raw, at) => readRecipe(raw, at, recipeIds, known));
      const voterIds = new Set<string>();
      const voters =
        record.voters === undefined
          ? undefined
          : each("voters", (raw, at) => readVoter(raw, at, voterIds));
      const postingId = record.postingId === undefined ? undefined : field("postingId", words);
      if (postingId && entityIds && !entityIds.has(postingId))
        report("INVALID_POLICY", path + ".postingId", "expected a visitor entity");
      const settingIds = new Set<string>();
      const settings = each("settings", (raw, at) =>
        readSetting(raw, at, settingIds, (spaceId, where, tell) => {
          if (!byId.has(spaceId)) tell("INVALID_POLICY", where, "expected a listed visitor space");
          else if (lotSet.has(spaceId)) tell("INVALID_POLICY", where, "a setting cannot be a lot");
          // A fresh visitor joins straight into the entry space, so it must never close.
          else if (spaceId === entrySpaceId)
            tell("INVALID_POLICY", where, "a setting cannot be the entry space");
        }),
      );
      if (settings?.length && record.quorum === undefined)
        report("MISSING_FIELD", `${path}.quorum`, "settings need a voting quorum");
      const quorum = record.quorum === undefined ? 2 : field("quorum", readQuorum);
      const votingMs = record.votingMs === undefined ? undefined : field("votingMs", positive);
      const cooldownMs =
        record.cooldownMs === undefined
          ? undefined
          : field("cooldownMs", (v, at) => nonNegativeInteger(v, at, "INVALID_POLICY"));
      const terms =
        record.terms === undefined
          ? undefined
          : field("terms", (v, at) => readTerms(v, at, settings));
      const claims = record.claims === undefined ? undefined : field("claims", parseClaims);
      return {
        builderRoles,
        residentRoles,
        claimable,
        lots,
        materials,
        recipes,
        settings,
        quorum,
        ...(voters && { voters }),
        ...(postingId && { postingId }),
        ...(votingMs !== undefined && { votingMs }),
        ...(cooldownMs !== undefined && { cooldownMs }),
        ...(terms && { terms }),
        ...(claims && { claims }),
      };
    }),
  );
}

const words = (value: unknown, path: string) => text(value, path, "INVALID_POLICY");

function readQuorum(value: unknown, at: string): CommonsPolicy["quorum"] {
  if (!isRecord(value)) return positive(value, at);
  const raw = exact(value, ["share", "outOf"], [], at, "INVALID_POLICY");
  const share = positive(raw.share, at + ".share");
  const outOf = positive(raw.outOf, at + ".outOf");
  if (share > outOf)
    fail("INVALID_POLICY", at + ".share", "expected a share no larger than the whole");
  return { share, outOf };
}

function readTerms(value: unknown, path: string, settings: CommonsPolicy["settings"] | undefined) {
  const byAction = new Map<string, string>();
  const seen = new Map<string, Set<string | undefined>>();
  return readEach(list(value, path), (item, index): CommonsTerms => {
    const at = path + "[" + index + "]";
    const rule = exact(
      item,
      ["action"],
      ["when", "days", "signedIn", "withinMs", "acts", "maxRooms"],
      at,
      "INVALID_POLICY",
    );
    const { action, signedIn } = rule;
    if (action !== "vote" && action !== "claim" && action !== "build")
      fail("INVALID_POLICY", at + ".action", "expected vote, claim or build");
    if (signedIn !== undefined && typeof signedIn !== "boolean")
      fail("INVALID_POLICY", at + ".signedIn", "expected a boolean");
    if (rule.maxRooms !== undefined && action !== "build")
      fail("INVALID_POLICY", at + ".maxRooms", "only building can limit rooms");
    let when: CommonsTerms["when"];
    if (rule.when !== undefined) {
      const condition = exact(
        rule.when,
        ["settingId", "optionId"],
        [],
        at + ".when",
        "INVALID_POLICY",
      );
      const settingId = words(condition.settingId, at + ".when.settingId");
      const optionId = words(condition.optionId, at + ".when.optionId");
      const setting = settings?.find((s) => s.id === settingId);
      if (settings && !setting)
        fail("INVALID_POLICY", at + ".when.settingId", "expected a listed setting");
      if (setting && !setting.options.some((o) => o.id === optionId))
        fail("INVALID_POLICY", at + ".when.optionId", "expected a listed option");
      if (byAction.has(action) && byAction.get(action) !== settingId)
        fail("INVALID_POLICY", at + ".when.settingId", "only one setting may govern an action");
      byAction.set(action, settingId);
      when = { settingId, optionId };
    }
    const options = seen.get(action) ?? new Set<string | undefined>();
    if (options.has(when?.optionId)) fail("INVALID_POLICY", at, "duplicate terms for this action");
    seen.set(action, options.add(when?.optionId));
    let acts: CommonsTerms["acts"];
    if (rule.acts !== undefined) {
      const required = exact(rule.acts, ["names", "count"], [], at + ".acts", "INVALID_POLICY");
      acts = {
        names: names(required.names, at + ".acts.names", true),
        count: positive(required.count, at + ".acts.count"),
      };
    }
    return {
      action,
      ...(when && { when }),
      ...(acts && { acts }),
      ...(signedIn !== undefined && { signedIn }),
      ...(rule.days !== undefined && { days: positive(rule.days, at + ".days") }),
      ...(rule.withinMs !== undefined && { withinMs: positive(rule.withinMs, at + ".withinMs") }),
      ...(rule.maxRooms !== undefined && {
        maxRooms: nonNegativeInteger(rule.maxRooms, at + ".maxRooms", "INVALID_POLICY"),
      }),
    };
  });
}

function readMaterial(raw: unknown, at: string, ids: Set<string>) {
  return readTogether<CommonsPolicy["materials"][number]>((attempt, report) => {
    const material = exact(raw, ["id", "name", "quantity"], [], at, "INVALID_POLICY", report);
    return {
      id: attempt(() => unique(material.id, `${at}.id`, ids)),
      name: attempt(() => words(material.name, `${at}.name`)),
      quantity: attempt(() => positive(material.quantity, `${at}.quantity`)),
    };
  });
}

function readRecipe(raw: unknown, at: string, ids: Set<string>, materials: KnownIds) {
  type Recipe = CommonsPolicy["recipes"][number];
  return readTogether<Recipe>((attempt, report) => {
    const needed = ["id", "name", "description", "inputs"];
    const recipe = exact(raw, needed, ["limit"], at, "INVALID_POLICY", report);
    const limit =
      "limit" in recipe &&
      attempt(() => {
        const path = `${at}.limit`;
        const value = exact(
          recipe.limit,
          ["units", "durationMs"],
          [],
          path,
          "INVALID_POLICY",
          report,
        );
        return {
          units: positive(value.units, `${path}.units`),
          durationMs: positive(value.durationMs, `${path}.durationMs`),
        };
      });
    const used = new Set<string>();
    const readInput = (item: unknown, j: number) =>
      readTogether<Recipe["inputs"][number]>((attempt, report) => {
        const loc = `${at}.inputs[${j}]`;
        const input = exact(item, ["material", "quantity"], [], loc, "INVALID_POLICY", report);
        const material = attempt(() => unique(input.material, `${loc}.material`, used));
        if (material !== undefined && !materials.has(material))
          report(
            "INVALID_POLICY",
            `${loc}.material`,
            `declare ${material} in commons.materials before using it in a recipe`,
          );
        return { material, quantity: attempt(() => positive(input.quantity, `${loc}.quantity`)) };
      });
    return {
      ...(limit && { limit }),
      id: attempt(() => unique(recipe.id, `${at}.id`, ids)),
      name: attempt(() => words(recipe.name, `${at}.name`)),
      description: attempt(() => words(recipe.description, `${at}.description`)),
      inputs: attempt(() => readEach(list(recipe.inputs, `${at}.inputs`, true), readInput)),
    };
  });
}

const effectKinds = ["goods", "work", "room", "resident", "household"] as const;

function readVoter(value: unknown, at: string, ids: Set<string>): CommonsVoter {
  return readTogether<CommonsVoter>((attempt, report) => {
    const row = exact(
      value,
      ["residentId", "work", "weights"],
      ["proposeAt"],
      at,
      "INVALID_POLICY",
      report,
    );
    const residentId = attempt(() => unique(row.residentId, at + ".residentId", ids));
    const work = attempt(() => names(row.work, at + ".work", false));
    const weights = attempt(() => {
      const raw = exact(row.weights, [], effectKinds, at + ".weights", "INVALID_POLICY", report);
      const entries: Partial<Record<OptionEffect["kind"], number>> = {};
      for (const kind of effectKinds) {
        if (raw[kind] === undefined) continue;
        const weight = attempt(() =>
          nonNegativeInteger(raw[kind], at + ".weights." + kind, "INVALID_POLICY"),
        );
        if (weight !== undefined) entries[kind] = weight;
      }
      return entries;
    });
    const proposeAt =
      row.proposeAt === undefined
        ? undefined
        : attempt(() => positive(row.proposeAt, at + ".proposeAt"));
    return { residentId, work, weights, ...(proposeAt !== undefined && { proposeAt }) };
  });
}

function readEffects(value: unknown, path: string): OptionEffect[] {
  return readEach(list(value, path), (item, i) =>
    readTogether<OptionEffect>((attempt, report) => {
      const at = path + "[" + i + "]";
      const row = exact(
        item,
        ["kind", "target", "amount", "reason"],
        [],
        at,
        "INVALID_POLICY",
        report,
      );
      const kind = effectKinds.find((key) => key === row.kind);
      if (!kind) report("INVALID_POLICY", at + ".kind", "expected a commons effect kind");
      const amount = attempt(() => {
        const value = row.amount;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || Object.is(value, -0))
          fail("INVALID_POLICY", at + ".amount", "expected a signed safe integer");
        return value;
      });
      return {
        kind,
        target: attempt(() => words(row.target, at + ".target")),
        amount,
        reason: attempt(() => words(row.reason, at + ".reason")),
      };
    }),
  );
}

function readSetting(
  raw: unknown,
  at: string,
  ids: Set<string>,
  checkSpace: (spaceId: string, at: string, report: Report) => void,
) {
  type Setting = CommonsPolicy["settings"][number];
  return readTogether<Setting>((attempt, report) => {
    const hours = isRecord(raw) && raw.kind === "hours";
    const needed = ["kind", "id", "name", "options", "initial"];
    if (hours) needed.push("spaceId", "dayLengthMs", "closedReason");
    const setting = exact(raw, needed, [], at, "INVALID_POLICY", report);
    const line = (key: string) => attempt(() => words(setting[key], `${at}.${key}`));
    const id = attempt(() => unique(setting.id, `${at}.id`, ids));
    const name = line("name");
    const initial = line("initial");
    const optionIds = new Set<string>();
    const optionsOf = <T>(read: (item: unknown, j: number) => T) => {
      const options = attempt(() => readEach(list(setting.options, `${at}.options`, true), read));
      const known = options ? optionIds : writtenIds(setting.options);
      if (initial !== undefined && !known.has(initial))
        report("INVALID_POLICY", `${at}.initial`, "expected a listed option id");
      return options;
    };
    const effectsOf = (raw: unknown, loc: string) =>
      raw === undefined ? undefined : attempt(() => readEffects(raw, loc + ".effects"));
    if (!hours) {
      if (setting.kind !== "choice")
        report("INVALID_POLICY", `${at}.kind`, "expected choice or hours");
      const options = optionsOf((item, j) =>
        readTogether<Extract<Setting, { kind: "choice" }>["options"][number]>((attempt, report) => {
          const loc = `${at}.options[${j}]`;
          const option = exact(item, ["id", "label"], ["effects"], loc, "INVALID_POLICY", report);
          const effects = effectsOf(option.effects, loc);
          return {
            ...(effects && { effects }),
            id: attempt(() => unique(option.id, `${loc}.id`, optionIds)),
            label: attempt(() => words(option.label, `${loc}.label`)),
          };
        }),
      );
      return { kind: "choice", id, name, initial, options };
    }
    const spaceId = line("spaceId");
    if (spaceId !== undefined) checkSpace(spaceId, `${at}.spaceId`, report);
    const dayLengthMs = attempt(() => positive(setting.dayLengthMs, `${at}.dayLengthMs`));
    const readOption = (item: unknown, j: number) =>
      readTogether<Extract<Setting, { kind: "hours" }>["options"][number]>((attempt, report) => {
        const loc = `${at}.options[${j}]`;
        const needed = ["id", "label", "opensAtMs", "closesAtMs"];
        const option = exact(item, needed, ["effects"], loc, "INVALID_POLICY", report);
        const time = (key: "opensAtMs" | "closesAtMs") =>
          attempt(() => nonNegativeInteger(option[key], `${loc}.${key}`, "INVALID_POLICY"));
        const id = attempt(() => unique(option.id, `${loc}.id`, optionIds));
        const label = attempt(() => words(option.label, `${loc}.label`));
        const opensAtMs = time("opensAtMs");
        const closesAtMs = time("closesAtMs");
        if (opensAtMs !== undefined && closesAtMs !== undefined && opensAtMs >= closesAtMs)
          report("INVALID_POLICY", `${loc}.closesAtMs`, "expected closing after opening");
        if (closesAtMs !== undefined && dayLengthMs !== undefined && closesAtMs > dayLengthMs)
          report("INVALID_POLICY", `${loc}.closesAtMs`, "expected closing within the day");
        const effects = effectsOf(option.effects, loc);
        return { id, label, opensAtMs, closesAtMs, ...(effects && { effects }) };
      });
    const options = optionsOf(readOption);
    const closedReason = line("closedReason");
    return { kind: "hours", id, name, spaceId, dayLengthMs, options, initial, closedReason };
  });
}

function parseClaims(value: unknown, path: string): NonNullable<CommonsPolicy["claims"]> {
  type Claims = NonNullable<CommonsPolicy["claims"]>;
  return readTogether<Claims>((attempt, report) => {
    const rule = exact(value, ["standing"], ["lapse"], path, "INVALID_POLICY", report);
    const standing = (["stays", "clears"] as const).find((one) => one === rule.standing);
    if (!standing) report("INVALID_POLICY", `${path}.standing`, "expected stays or clears");
    if (rule.lapse === undefined) return { standing };
    const at = `${path}.lapse`;
    const lapse = attempt(() =>
      readTogether<NonNullable<Claims["lapse"]>>((attempt, report) => {
        const needed = ["afterMs", "warnMs", "tending"];
        const raw = exact(rule.lapse, needed, [], at, "INVALID_POLICY", report);
        const afterMs = attempt(() => positive(raw.afterMs, `${at}.afterMs`));
        const warnMs = attempt(() => positive(raw.warnMs, `${at}.warnMs`));
        if (warnMs !== undefined && afterMs !== undefined && warnMs >= afterMs)
          report("INVALID_POLICY", `${at}.warnMs`, "expected a warning after the claim is tended");
        const tending = attempt(() => names(raw.tending, `${at}.tending`, true));
        tending?.forEach((act, i) => {
          if (!(COMMONS_TENDING as readonly string[]).includes(act))
            report(
              "INVALID_POLICY",
              `${at}.tending[${i}]`,
              `expected ${COMMONS_TENDING.join(", ")}`,
            );
        });
        return { afterMs, warnMs, tending: tending as CommonsTending[] | undefined };
      }),
    );
    return { standing, ...(lapse && { lapse }) };
  });
}
