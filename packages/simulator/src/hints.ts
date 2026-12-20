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

function safe(policy: Policy, seen: Seen, text: string, authored = true) {
  const sentence = ` ${normalized(text)} `;
  const mentions = (name: string) => sentence.includes(` ${normalized(name)} `);
  const visibleNames = new Set(
    [...seen.placeNames, ...seen.names.values()].map((name) => name.toLowerCase()),
  );
  const publicWords = new Set([...visibleNames].map(normalized));
  // A public name such as Beacon Hall can normalize to the private id beacon.hall.
  const hiddenId = (id: string) =>
    !visibleNames.has(id.toLowerCase()) &&
    mentions(id) &&
    (!publicWords.has(normalized(id)) || text.toLowerCase().includes(id.toLowerCase()));
  for (const match of sentence.matchAll(/ visitor (object|group) ([0-9]+)(?= )/g)) {
    if (!seen.names.has(`visitor-${match[1]}-${match[2]}`)) return false;
  }
  for (const room of policy.spaces) {
    // Walkthrough moves already require a visible exit. Fixed verbs like "pick up" can
    // otherwise be mistaken for an undiscovered direction.
    if (
      authored &&
      room.exits.some(({ name }) => !seen.exits.has(name.toLowerCase()) && mentions(name))
    )
      return false;
    if (hiddenId(room.id) || (!visibleNames.has(room.name.toLowerCase()) && mentions(room.name)))
      return false;
  }
  for (const item of policy.entities) {
    if (
      (!seen.names.has(item.id) && hiddenId(item.id)) ||
      (!visibleNames.has(item.name.toLowerCase()) && mentions(item.name)) ||
      (item.group && !visibleNames.has(item.group.toLowerCase()) && mentions(item.group))
    )
      return false;
  }
  return true;
}

function perceived(policy: Policy, seen: Seen, when: GameFact) {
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
    case "referee":
      return undefined;
  }
}

export function selectHint(
  policy: Policy,
  seen: Seen,
  answer: GameAnswer,
  earned: readonly { id: string }[],
  level: Hint["level"],
  next: () => GameAction | undefined,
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
    const entry = hints.points.find((hint) => !earned.some((point) => point.id === hint.point));
    if (!entry) return unavailable;
    const when = policy.game?.points?.find((point) => point.id === entry.point)?.when;
    if (when && perceived(policy, seen, when)) text = entry[level];
  } else {
    const step = next();
    if (!step) return unavailable;
    text = suggestion(step, level, seen, answer.look);
  }
  if (!text || !safe(policy, seen, text, hints.policy === "authored"))
    text =
      hints.unseen && safe(policy, seen, hints.unseen)
        ? hints.unseen
        : "Something you haven't found yet would help.";
  return { hint: { level, text, cost: hints.cost ?? 0 } };
}
