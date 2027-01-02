import {
  MEDIA_ITEM_ID,
  TRIED,
  VISITOR_BRING,
  VISITOR_JOIN,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_SOUND,
  VISITOR_WITHDRAW,
  VISITOR_WRITE,
} from "@clockgrove/application";
import { standingInstruction } from "@clockgrove/domain";
import { guestFamilies } from "./guest-tools/listed-families.js";
import { stringLeaves } from "./sensitive-text.js";

// Only omit field names at the level where that command defines them. Unknown
// keys and open records still carry caller text, even under a familiar name.
const visitorFields: Readonly<Record<string, readonly string[]>> = {
  [VISITOR_JOIN]: ["name", "allowSkip"],
  [VISITOR_BRING]: ["item"],
  [VISITOR_WITHDRAW]: ["thing"],
  "visitor.leave": ["permanent"],
  "visitor.move": ["exit"],
  "visitor.wait": ["minutes", "until", "allowSkip", "rest"],
  "visitor.say": ["text", "actorId", "clarify"],
  "visitor.emote": ["text"],
  "visitor.whisper": ["text", "recipient"],
  "visitor.answer": ["text", "actorId", "sources", "plainReason"],
  [VISITOR_REFEREE]: ["action", "toolId", "targetId", "onlyNamed", "confirmCommandId"],
  [VISITOR_WRITE]: ["target", "text"],
  "visitor.reply": ["target", "with"],
  "visitor.tear": ["target", "confirmCommandId"],
  "visitor.examine": ["target", "sense"],
  "visitor.play": ["target"],
  "visitor.use": ["toolId", "targetId", "use", "action", "confirmCommandId"],
  "visitor.shove": ["characterId", "objectId"],
  "visitor.fasten": ["target", "word"],
  "visitor.unfasten": ["target"],
  "visitor.force": ["target", "toolId"],
  "visitor.bar": ["objectId", "targetId", "confirmCommandId"],
  "visitor.brace": ["objectId", "exit", "confirmCommandId"],
  "visitor.stand": ["instruction", "stopFollowing", "stepOut", "peer", "follow"],
  "visitor.ask": ["characterId", "action", "confirmCommandId"],
  "visitor.mobility": ["action", "confirmCommandId"],
  "visitor.try": ["gameId", "result", "type", "action", "confirmCommandId"],
  "visitor.commons": ["action", "confirmCommandId"],
  "visitor.care": ["action", "confirmCommandId"],
  [VISITOR_SENSE]: ["action"],
  [VISITOR_SOUND]: ["action"],
  "visitor.order": ["characterId", "place", "task", "word"],
  "visitor.question": ["characterId"],
  "visitor.hear": [],
  "visitor.detain": ["characterId"],
};

const commons = new Map(
  guestFamilies.flatMap((family) => Object.entries(family.commons?.actions ?? {})),
);
const actions: Readonly<Record<string, readonly string[]>> = {
  "visitor.ask": ["kind"],
  "visitor.mobility": ["kind", "objectId", "containerId", "recipient", "giftId"],
  "visitor.use": ["kind", "toolId", "targetId", "materialId"],
  "visitor.care": ["kind", "choice", "objectId", "personaId", "agree"],
  [VISITOR_SENSE]: ["kind", "target"],
  [VISITOR_SOUND]: ["kind", "at"],
};
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fieldsOf(type: string, key: string, value: unknown) {
  if (!record(value)) return;
  if (type === "visitor.whisper" && key === "recipient")
    return ["kind", "personaId", "characterId"];
  if (
    type === "visitor.stand" &&
    key === "instruction" &&
    standingInstruction.safeParse(value).success
  )
    return Object.keys(value);
  if (key !== "action") return;
  if (type === "visitor.commons" && typeof value.kind === "string") {
    const schema = commons.get(value.kind);
    return ["kind", ...(schema?.fields ?? []), ...(schema?.optional ?? [])];
  }
  return actions[type];
}

function words(type: string, key: string, value: unknown): string[] {
  const fields = fieldsOf(type, key, value);
  if (!fields || !record(value)) return stringLeaves(value);
  const texts: string[] = [];
  for (const [field, item] of Object.entries(value)) {
    if (!fields.includes(field)) texts.push(field);
    if (
      type === "visitor.stand" &&
      field === "payload" &&
      fields.includes(field) &&
      typeof value.type === "string" &&
      value.type !== "visitor.stand"
    )
      texts.push(...visitorText({ type: value.type, payload: item }));
    else if (
      (type === "visitor.sound" && field === "at") ||
      (type === "visitor.mobility" && field === "recipient")
    ) {
      if (!record(item)) texts.push(...stringLeaves(item));
      else
        for (const [name, part] of Object.entries(item)) {
          if (!["kind", "personaId", "characterId", "objectId", "exit"].includes(name))
            texts.push(name);
          texts.push(...stringLeaves(part));
        }
    } else texts.push(...stringLeaves(item));
  }
  return texts;
}

export function visitorText({ type, payload }: { type: string; payload: unknown }): string[] {
  if (!record(payload) || !Object.hasOwn(visitorFields, type)) return stringLeaves(payload);
  const fields = visitorFields[type]!;
  const texts: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (
      typeof value === "string" &&
      ((type === VISITOR_BRING && key === "item" && MEDIA_ITEM_ID.test(value)) ||
        (type === VISITOR_WITHDRAW && key === "thing" && /^brought\.[0-9a-f]{32}$/u.test(value)))
    )
      continue;
    if (key !== "schemaVersion" && !fields.includes(key)) texts.push(key);
    if (
      type === "visitor.try" &&
      key === "action" &&
      typeof payload.type === "string" &&
      TRIED.has(payload.type)
    )
      texts.push(...visitorText({ type: payload.type, payload: value }));
    else texts.push(...words(type, key, value));
  }
  return texts;
}
