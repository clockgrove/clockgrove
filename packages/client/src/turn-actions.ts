import { ContractDecodeError, literal, record, string } from "@clockgrove/contracts/client";
import { choice, fieldsAt } from "./decode.js";

const fields = fieldsAt("action");

const use = choice("strike", "pry", "open", "consume");
const sense = choice("listen", "touch", "light", "extinguish");
export const sound = choice("sound-stopped", "sound-returned");
/** How a test of skill went, and whether the player's app claimed it or the rules gave it. */
export const skill = {
  test: string,
  result: choice("good", "fair", "poor"),
  source: choice("app-claim", "fair-default"),
};
export const actions = [
  "move",
  "pickup",
  "drop",
  "put",
  "use",
  "light",
  "extinguish",
  "refill",
  "listen",
  "touch",
  "talk",
  "say",
  "whisper",
  "give",
  "wait",
  "pour",
  "recall",
  "deposit",
  "unfasten",
  "fasten",
  "force",
  "brace",
  "teach",
  "learn",
  "read",
  "rest",
  "referee",
  "hit",
  "mend",
  "bar",
  "claim",
  "allow",
  "restore",
  "lift",
  "hold",
  "leg-up",
  "steady",
  "accept",
  "decline",
  "let-go",
  "show",
  "pass",
  "play",
  "bring",
  "shove",
  "hush",
] as const;

export function text(value: unknown, path: string) {
  const result = string(value, path);
  if (!result) throw new ContractDecodeError(path, "expected a nonempty string");
  return result;
}

/** Free text follows visitor speech rules: 1–512 UTF-16 code units, not blank, well-formed, no NUL. */
function refereeText(value: unknown, path: string) {
  const text = string(value, path);
  if (text.length > 512 || text.trim() === "" || text.includes("\u0000") || !text.isWellFormed())
    throw new ContractDecodeError(path, "expected 1-512 characters of well-formed text");
  return text;
}

function refereeAction(value: unknown, path: string) {
  return fields(
    { kind: choice("referee"), action: refereeText },
    { toolId: string, targetId: string },
  )(value, path);
}

export function normalizedAction(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, actions, path);
  switch (kind) {
    case "move":
      return fields({ kind: choice(kind), exit: string })(value, path);
    case "pickup":
    case "drop":
    // In a game someone joined, from the entry: call back a thing another visitor holds.
    case "recall":
    // In a cave, at home: bank a carried treasure; drop only sets a thing down.
    case "deposit":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    case "put":
      return fields({ kind: choice(kind), objectId: string, containerId: string })(value, path);
    // Pour a carried holder into another holder or onto a thing; without `into`, onto the ground.
    case "pour":
      return fields({ kind: choice(kind), objectId: string }, { into: string })(value, path);
    case "use":
      return fields({ kind: choice(kind), targetId: string, toolId: string, use })(value, path);
    case "light":
    case "extinguish":
      return fields({ kind: choice(kind), target: string })(value, path);
    // In an expedition: refill the carried light from the place named `from`.
    case "refill":
      return fields({ kind: choice(kind), target: string, from: text })(value, path);
    case "listen":
    case "touch":
    case "wait":
      return fields({ kind: choice(kind) })(value, path);
    case "talk":
      return fields({ kind: choice(kind), characterId: string }, { topic: text })(value, path);
    // Push a character here, or ask one not to tell what it knows of you.
    case "shove":
    case "hush":
      return fields({ kind: choice(kind), characterId: string })(value, path);
    case "say":
      return fields({ kind: choice(kind), text })(value, path);
    // Speech only the named visitor or inhabitant hears.
    case "whisper":
      return fields({ kind: choice(kind), personId: string, text })(value, path);
    // To a character at once; to another visitor an offer they take with accept, help give.
    case "give":
      return fields({ kind: choice(kind), objectId: string, characterId: string })(value, path);
    // What fastens an exit here, by its name, or a thing, by its handle.
    case "unfasten":
    case "fasten":
      return fields({ kind: choice(kind), target: text }, { word: text })(value, path);
    case "force":
      return fields({ kind: choice(kind), target: text }, { toolId: string })(value, path);
    // Set a carried thing against an exit here.
    case "brace":
      return fields({ kind: choice(kind), objectId: string, exit: text })(value, path);
    // Know-how by its id, to or from a person here.
    case "teach":
      return fields({ kind: choice(kind), knowHow: text, to: text })(value, path);
    case "learn":
      return fields({ kind: choice(kind), knowHow: text, from: text })(value, path);
    case "read":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    // In a game with tiredness: rest a turn.
    case "rest":
      return fields({ kind: choice(kind) })(value, path);
    case "referee":
      return refereeAction(value, path);
    // Strike a thing in reach, or a visitor where the pack allows harm, with a carried tool.
    case "hit":
      return fields({ kind: choice(kind), toolId: text, targetId: text })(value, path);
    case "mend":
      return fields({ kind: choice(kind), targetId: text, materialId: text, toolId: text })(
        value,
        path,
      );
    case "bar":
      return fields({ kind: choice(kind), objectId: text, targetId: text })(value, path);
    case "claim":
      return fields({ kind: choice(kind), objectId: text })(value, path);
    // The claimer lets the visitor `personId` damage the thing.
    case "allow":
      return fields({ kind: choice(kind), objectId: text, personId: text })(value, path);
    // The game's starter puts a broken thing back, by its pack id or name.
    case "restore":
      return fields({ kind: choice(kind), objectId: text })(value, path);
    // Ask a person here to lift a thing with you, or for a leg up or a steadied way.
    case "lift":
      return fields({ kind: choice(kind), objectId: string, personId: string })(value, path);
    // Ask a person here to hold a thing, or hold a carried thing, a lit light say, to another.
    case "hold":
      return "targetId" in record(value, path)
        ? fields({ kind: choice(kind), objectId: string, targetId: string })(value, path)
        : fields({ kind: choice(kind), objectId: string, personId: string })(value, path);
    case "leg-up":
    case "steady":
      return fields({ kind: choice(kind), exit: string, personId: string })(value, path);
    // Answer the ask of the person `personId`.
    // A yes names the ask it agrees to, as the answer's together lists it.
    case "accept":
      return fields(
        {
          kind: choice(kind),
          personId: string,
          help: choice("lift", "leg-up", "hold", "steady", "give"),
        },
        { objectId: string, exit: string },
      )(value, path);
    case "decline":
      return fields({ kind: choice(kind), personId: string })(value, path);
    case "let-go":
      return fields({ kind: choice(kind) })(value, path);
    // A piece the visitor holds, to one visitor here, or played for everyone here.
    case "show":
    case "pass":
      return fields({ kind: choice(kind), pieceId: text, personId: text })(value, path);
    // A held piece, or a photograph or recording someone brought, by its id in look.
    case "play":
      return "objectId" in record(value, path)
        ? fields({ kind: choice(kind), objectId: string })(value, path)
        : fields({ kind: choice(kind), pieceId: text })(value, path);
    // A photo or recording of the visitor's own that passed the world, by its item id.
    case "bring":
      return fields({ kind: choice(kind), item: text })(value, path);
  }
}

export const factKind = choice(
  "sensed",
  "moved",
  "pickup",
  "drop",
  "put",
  "use",
  "sound-stopped",
  "sound-returned",
  "skill",
);
export function fact(value: unknown, path: string) {
  const kind = factKind(record(value, path).kind, path);
  switch (kind) {
    case "sensed":
      return fields({ kind: choice(kind), sense })(value, path);
    case "moved":
      return fields({ kind: choice(kind), spaceId: string })(value, path);
    case "pickup":
    case "drop":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    case "put":
      return fields({ kind: choice(kind), objectId: string, containerId: string })(value, path);
    case "use":
      return fields({ kind: choice(kind), targetId: string, use })(value, path);
    case "sound-stopped":
    case "sound-returned":
      return fields({ kind: sound })(value, path);
    case "skill":
      return fields({ kind: choice(kind), test: string, result: skill.result })(value, path);
  }
}
