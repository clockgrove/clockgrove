import type { DamageNotice } from "@clockgrove/application";
import { decodeCanonicalNode, sentenceName } from "@clockgrove/contracts";
import { type HarmChange, samePerson, type WorldEvent } from "@clockgrove/domain";
import type { DamageEffects, RecordedUse, visitorItem } from "@clockgrove/kernel";

const harmCauses = {
  blow: "A blow",
  fall: "A falling object",
  collapse: "A collapse",
  deepWater: "Deep water",
  battle: "A lost battle",
};

/** Contact is felt directly. It does not establish who was seen or heard. */
export function personalHarm(
  payload: unknown,
  kernel: WorldEvent | undefined,
  player: Parameters<typeof samePerson>[0],
) {
  const record = payload as {
    waterHarm?: WorldEvent["waterHarm"];
    battleHarm?: { changes?: readonly HarmChange[] };
    damage?: readonly unknown[];
    notice?: { cascade?: readonly unknown[] };
  };
  const damage = record.damage ?? record.notice?.cascade;
  const contact =
    kernel?.type === "structure.damaged" ||
    kernel?.type === "resident.stepped" ||
    kernel?.type === "resident.dropped" ||
    kernel?.type === "resident.took"
      ? kernel.payload.damage?.harm
      : Array.isArray(damage)
        ? (decodeCanonicalNode(damage) as DamageEffects).harm
        : undefined;
  const changes = [kernel?.waterHarm ?? record.waterHarm, record.battleHarm, contact];
  return changes.flatMap((group) =>
    (group?.changes ?? []).flatMap((change) =>
      !("objectId" in change.target) && samePerson(change.target, player)
        ? [`${harmCauses[change.kind]} took your health from ${change.from} to ${change.to}.`]
        : [],
    ),
  );
}

interface Named {
  readonly name: string;
  readonly article?: string;
}
/** A name as its author has it read inside a sentence. */
export function handlingName(thing: Named | undefined, fallback = "something") {
  return thing ? sentenceName(thing) : fallback;
}
/** The same name where a sentence begins with it. */
export function subjectName(thing: Named | undefined, fallback?: string) {
  return thing ? sentenceName(thing, true) : (fallback ?? "something");
}

type Shown = (id: string) => Promise<ReturnType<typeof visitorItem>>;
type Use = Omit<RecordedUse, "use"> & {
  use?: RecordedUse["use"] | "hit" | "mend";
  kind?: string;
  materialId?: string;
  damage?: readonly unknown[];
  notice?: DamageNotice;
};

const actions: Readonly<Record<string, string>> = {
  hit: "strikes",
  strike: "strikes",
  pry: "pries at",
  open: "opens",
  consume: "consumes",
  mend: "mends",
  tear: "tears up",
  shove: "shoves",
  show: "shows",
  feed: "feeds",
  lead: "leads",
  unlead: "stops leading",
  bind: "binds",
};

/** Breaks and falls have separate notices with their own sight lines. */
export async function visibleDamage(
  record: readonly unknown[] | undefined,
  here: string,
  shown: Shown,
  hitTarget?: string,
) {
  if (!record) return "";
  const { changes } = decodeCanonicalNode(record) as DamageEffects;
  let text =
    hitTarget && !changes.some((change) => change.how === "blow" && change.objectId === hitTarget)
      ? " It shows no new damage."
      : "";
  for (const [index, change] of changes.entries()) {
    const prior = changes[index - 1];
    if (prior?.to === "fallen" && prior.on === change.objectId && prior.objectId === change.by)
      continue;
    if (change.spaceId !== here || change.to === "broken" || change.to === "fallen") continue;
    const item = await shown(change.objectId);
    const name = subjectName(item, "Something");
    if (change.how === "mend") {
      if (change.made && change.made !== change.objectId) {
        const made = await shown(change.made);
        if (made) text += ` ${subjectName(made)} is whole again.`;
      }
      continue;
    }
    text += ` ${name} ${change.to === "cracked" ? "cracks" : "is marked"}.`;
  }
  return text;
}

export async function visibleUse(
  payload: unknown,
  here: string,
  who: string,
  shown: Shown,
  person: (id: string) => { name: string },
) {
  const {
    spaceId,
    targetId,
    toolId,
    materialId,
    use,
    kind,
    notice,
    condition,
    toolCondition,
    damage,
  } = payload as Use;
  if (spaceId !== here || !use || notice) return;
  if (!Object.hasOwn(actions, use))
    return { text: `${who} acts here.`, targetId: undefined, related: undefined };
  const target = kind === "strike" ? undefined : await shown(targetId);
  const tool = toolId ? await shown(toolId) : undefined;
  const material = materialId ? await shown(materialId) : undefined;
  const what = kind === "strike" ? person(targetId).name : handlingName(target);
  const withTool = toolId ? ` with ${handlingName(tool)}` : "";
  const using = materialId && materialId !== targetId ? `, using up ${handlingName(material)}` : "";
  let text = `${who} ${actions[use]} ${what}${withTool}${using}.`;
  if (use === "show") text = `${who} shows ${handlingName(tool)} to ${what}.`;
  if (condition?.broken && use !== "tear") text += " It breaks.";
  else if (condition?.mark && (use === "strike" || use === "pry")) text += " It bears a mark.";
  if (toolCondition?.broken) text += ` ${subjectName(tool, "The tool")} breaks.`;
  text += await visibleDamage(damage, here, shown, use === "hit" ? targetId : undefined);
  return { text, targetId: target?.id, related: tool?.id };
}

interface Notice {
  change: { objectId: string; to: string; on?: string; pieces?: readonly string[] };
  impact?: DamageNotice["impact"];
  spilled?: readonly string[];
}

export async function visibleNotice(notice: Notice, atLanding: boolean, shown: Shown) {
  const { change, spilled } = notice;
  const name = subjectName(await shown(change.objectId), "Something");
  const on = atLanding && change.on && (await shown(change.on));
  if (change.to === "fallen") {
    const impact =
      atLanding && notice.impact
        ? ` ${on ? subjectName(on) : "Something"} ${notice.impact === "cracked" ? "cracks" : "is marked"}.`
        : "";
    return `${name} falls${on ? ` onto ${handlingName(on)}` : ""}.${impact}`;
  }
  let text = `${name} breaks.`;
  const parts = new Map<string, number>();
  for (const id of change.pieces ?? []) {
    const item = await shown(id);
    if (item) {
      const part = handlingName(item);
      parts.set(part, (parts.get(part) ?? 0) + 1);
    }
  }
  const remains = Array.from(parts, ([part, count]) => (count === 1 ? part : `${count} ${part}s`));
  if (remains.length) text = `${name} breaks into ${remains.join(" and ")}.`;
  for (const id of spilled ?? []) {
    const item = await shown(id);
    if (item) text += ` ${subjectName(item)} comes out.`;
  }
  return text;
}

export function soundOfUse(payload: unknown, notice: Notice | undefined) {
  if (notice) return notice.change.to === "fallen" ? "a heavy thud" : "a crash";
  const { use, condition } = payload as Use;
  if (condition?.broken) return "a crash";
  switch (use) {
    case "strike":
    case "hit":
      return "a sharp blow";
    case "pry":
      return "a creak";
    case "mend":
      return "the tapping of a repair";
    case "tear":
      return "a ripping sound";
    case "open":
      return "something opening";
    case "shove":
      return "a scrape";
    default:
      return "a rustle";
  }
}
