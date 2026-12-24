import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import type { GameFact } from "@clockgrove/world-pack-sdk";
import type { GameAction, GameAnswer, PrivateGameDefinition } from "./private-game.js";

type Policy = PrivateGameDefinition["policy"];
export type Hint = {
  readonly level: "nudge" | "pointer" | "answer";
  readonly text: string;
  readonly cost: number;
};
export type HintResult =
  | { hint: Hint }
  | { refusal: { code: "hints-off" | "no-hint"; reason: string } };
/** Whether an authored hint gives away something the player has not found. */
export interface HintScreen {
  readonly key: string;
  readonly text: string;
  readonly seen: readonly string[];
  readonly unseen: readonly string[];
}
export interface HintVerdict {
  readonly key: string;
  readonly reveals: boolean;
}

export function observations() {
  const names = new Map<string, string>();
  const places = new Set<string>();
  const placeNames = new Set<string>();
  const exits = new Set<string>();
  function record({ look, found }: GameAnswer) {
    const size = names.size + places.size + placeNames.size;
    if (look.ok) {
      places.add(look.spaceId);
      placeNames.add(look.name);
      for (const exit of look.exits) exits.add(exit.name.toLowerCase());
      for (const item of look.entities) names.set(item.id, item.name);
    }
    for (const item of found ?? []) names.set(item.id, item.name);
    return size < names.size + places.size + placeNames.size;
  }
  return { names, places, placeNames, exits, record };
}

type Seen = ReturnType<typeof observations>;

function normalized(text: string) {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      // In continuous scripts a name may abut the rest of a sentence.
      .replace(
        /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])/gu,
        " $1 ",
      )
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
      .trim()
  );
}

function visibleNames(seen: Seen) {
  return new Set([...seen.placeNames, ...seen.names.values()].map((name) => name.toLowerCase()));
}

/** The text names an unseen internal id or an unseen visitor handle. */
function namesHiddenHandle(policy: Policy, seen: Seen, text: string) {
  const sentence = ` ${normalized(text)} `;
  const mentions = (name: string) => sentence.includes(` ${normalized(name)} `);
  const visible = visibleNames(seen);
  const publicWords = new Set([...visible].map(normalized));
  // A public name such as Beacon Hall can normalize to the private id beacon.hall.
  const hiddenId = (id: string) =>
    !visible.has(id.toLowerCase()) &&
    mentions(id) &&
    (!publicWords.has(normalized(id)) || text.toLowerCase().includes(id.toLowerCase()));
  for (const match of sentence.matchAll(/ visitor (object|group) ([0-9]+)(?= )/g)) {
    if (!seen.names.has(`visitor-${match[1]}-${match[2]}`)) return true;
  }
  return (
    policy.spaces.some((room) => hiddenId(room.id)) ||
    policy.entities.some((item) => !seen.names.has(item.id) && hiddenId(item.id))
  );
}

function safe(policy: Policy, seen: Seen, text: string, authored = true) {
  if (namesHiddenHandle(policy, seen, text)) return false;
  const sentence = ` ${normalized(text)} `;
  const mentions = (name: string) => sentence.includes(` ${normalized(name)} `);
  const visible = visibleNames(seen);
  for (const room of policy.spaces) {
    // Walkthrough moves already require a visible exit. Fixed verbs like "pick up" can
    // otherwise be mistaken for an undiscovered direction.
    if (
      authored &&
      room.exits.some(({ name }) => !seen.exits.has(name.toLowerCase()) && mentions(name))
    )
      return false;
    if (!visible.has(room.name.toLowerCase()) && mentions(room.name)) return false;
  }
  for (const item of policy.entities) {
    if (
      (!visible.has(item.name.toLowerCase()) && mentions(item.name)) ||
      (item.group && !visible.has(item.group.toLowerCase()) && mentions(item.group))
    )
      return false;
  }
  return true;
}

/** Whether exact checks settle an authored hint text, else the question a judgement answers. */
function screen(policy: Policy, seen: Seen, text: string): boolean | HintScreen {
  if (namesHiddenHandle(policy, seen, text)) return false;
  const visible = visibleNames(seen);
  const seenNames = [
    ...new Set([...seen.placeNames, ...seen.names.values(), ...seen.exits]),
  ].sort();
  const known = new Set(seenNames.map((name) => name.toLowerCase()));
  const unseen = [
    ...new Set(
      [
        ...policy.spaces.flatMap((room) => [
          ...(visible.has(room.name.toLowerCase()) ? [] : [room.name]),
          ...room.exits
            .map(({ name }) => name)
            .filter((name) => !seen.exits.has(name.toLowerCase())),
        ]),
        ...policy.entities.flatMap((item) =>
          [item.name, ...(item.group ? [item.group] : [])].filter(
            (name) => !visible.has(name.toLowerCase()),
          ),
        ),
      ].filter((name) => !known.has(name.toLowerCase())),
    ),
  ].sort();
  if (!unseen.length) return true;
  const words = new Set(seenNames.flatMap((name) => normalized(name).split(" ")));
  if (
    normalized(text)
      .split(" ")
      .every((word) => !word || words.has(word))
  )
    // Seen words can still spell an unseen name, such as an exit "hut mouth"; the name screen
    // settles these without a call.
    return !unseen.some((name) => ` ${normalized(text)} `.includes(` ${normalized(name)} `));
  return {
    key: sha256Hex(canonicalBytes({ text, seen: seenNames, unseen })),
    text,
    seen: seenNames,
    unseen,
  };
}

function perceived(policy: Policy, seen: Seen, when: GameFact): boolean | string | undefined {
  const observed = (item: Policy["entities"][number], index: number) =>
    seen.names.has(item.discoverBy || item.group ? `visitor-object-${index}` : item.id);
  const known = (id: string) =>
    policy.entities.some((item, index) => item.id === id && observed(item, index));
  switch (when.kind) {
    case "put":
      return known(when.objectId) && known(when.containerId);
    case "use":
      return (
        known(when.targetId) &&
        policy.entities.some(
          (item, index) =>
            item.id !== when.targetId && item.toolUses?.includes(when.use) && observed(item, index),
        )
      );
    case "pickup":
    case "drop":
      return known(when.objectId);
    case "moved":
      return seen.places.has(when.spaceId);
    case "sound-stopped":
    case "sound-returned": {
      const sound = policy.standingSounds?.find((s) => s.id === when.soundId);
      return (
        sound &&
        (sound.entityId ? known(sound.entityId) : sound.spaceId && seen.places.has(sound.spaceId))
      );
    }
    case "sensed":
      return (
        when.sense === "listen" ||
        when.sense === "touch" ||
        policy.entities.some((item, index) => item.light && observed(item, index))
      );
    case "skill": {
      const test = policy.game?.skillTests?.find(({ id }) => id === when.test);
      return !!test && perceived(policy, seen, test.act);
    }
  }
}

function suggestion(step: GameAction, level: Hint["level"], seen: Seen, look: GameAnswer["look"]) {
  const name = (id: string) => seen.names.get(id);
  const choose = (nudge: string, pointer: string, answer: string) =>
    ({ nudge, pointer, answer })[level];
  switch (step.kind) {
    case "move":
      return look.ok && look.exits.some((exit) => exit.name === step.exit)
        ? choose("Consider another direction.", "Try one of the visible exits.", `Go ${step.exit}.`)
        : undefined;
    case "listen":
    case "touch":
      return choose(
        "Try another sense.",
        step.kind === "listen" ? "What can you hear?" : "What can you feel?",
        step.kind === "listen" ? "Listen." : "Touch.",
      );
    case "pickup":
    case "drop": {
      const item = name(step.objectId);
      return (
        item &&
        choose(
          "Consider what you carry.",
          `Think about ${item}.`,
          `${step.kind === "pickup" ? "Pick up" : "Drop"} ${item}.`,
        )
      );
    }
    case "put": {
      const item = name(step.objectId),
        container = name(step.containerId);
      return (
        item &&
        container &&
        choose(
          "Consider where things belong.",
          `Think about ${container}.`,
          `Put ${item} in ${container}.`,
        )
      );
    }
    case "use": {
      const tool = name(step.toolId),
        target = name(step.targetId);
      return (
        tool &&
        target &&
        choose("A tool could help.", `Try using ${tool}.`, `Use ${tool} to ${step.use} ${target}.`)
      );
    }
    case "light":
    case "extinguish": {
      const target = name(step.target);
      return (
        target &&
        choose(
          "Consider the lighting.",
          `Think about ${target}.`,
          `${step.kind === "light" ? "Light" : "Extinguish"} ${target}.`,
        )
      );
    }
    default:
      return undefined;
  }
}

/** The authored hint text for this level, `null` when none applies, undefined when spent. */
function authoredText(
  policy: Policy,
  seen: Seen,
  earned: readonly { id: string }[],
  level: Hint["level"],
) {
  const hints = policy.game?.hints;
  const entry =
    hints?.policy === "authored"
      ? hints.points.find((hint) => !earned.some((point) => point.id === hint.point))
      : undefined;
  if (!entry) return undefined;
  const when = policy.game?.points?.find((point) => point.id === entry.point)?.when;
  return when && perceived(policy, seen, when) ? entry[level] : null;
}

/** The question `selectHint` would put to its judge now, if exact checks do not settle it. */
export function hintScreen(
  policy: Policy,
  seen: Seen,
  answer: GameAnswer,
  earned: readonly { id: string }[],
  level: Hint["level"],
): HintScreen | undefined {
  if (policy.game?.hints?.policy !== "authored" || answer.outcome === "won") return undefined;
  const text = authoredText(policy, seen, earned, level);
  const asked = text ? screen(policy, seen, text) : true;
  return typeof asked === "boolean" ? undefined : asked;
}

/**
 * `judge` answers whether an authored hint reveals something unseen, or undefined for no
 * decision; then the name screen decides.
 */
export function selectHint(
  policy: Policy,
  seen: Seen,
  answer: GameAnswer,
  earned: readonly { id: string }[],
  level: Hint["level"],
  next: () => GameAction | undefined,
  judge?: (screen: HintScreen) => boolean | undefined,
): HintResult {
  const hints = policy.game?.hints;
  if (!hints || hints.policy === "off") {
    const reason = hints?.offReason;
    return {
      refusal: {
        code: "hints-off",
        reason: reason && safe(policy, seen, reason) ? reason : "Hints are off.",
      },
    };
  }
  const unavailable = {
    refusal: { code: "no-hint", reason: "No further hint is available." },
  } as const;
  if (answer.outcome === "won") return unavailable;
  let text: string | undefined;
  if (hints.policy === "authored") {
    const authored = authoredText(policy, seen, earned, level);
    if (authored === undefined) return unavailable;
    if (authored) {
      const asked = screen(policy, seen, authored);
      const reveals = typeof asked === "boolean" ? !asked : judge?.(asked);
      if (reveals === undefined ? safe(policy, seen, authored, true) : !reveals) text = authored;
    }
  } else {
    const step = next();
    if (!step) return unavailable;
    text = suggestion(step, level, seen, answer.look);
    if (text && !safe(policy, seen, text, false)) text = undefined;
  }
  if (!text)
    text =
      hints.unseen && safe(policy, seen, hints.unseen)
        ? hints.unseen
        : "Something you haven't found yet would help.";
  return { hint: { level, text, cost: hints.cost ?? 0 } };
}
