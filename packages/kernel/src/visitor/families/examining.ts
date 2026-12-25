import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { hasCharacter, type WorldEntity, type WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../../cognition/perceptions.js";
import { resolveVisitorSpeechAudience } from "../../perception/resolver.js";
import { describeAmount } from "../amounts.js";
import { useConditions } from "../effects.js";
import type { VisitorFamily } from "../family.js";
import { visitorDark } from "../light.js";
import { type CarryingMap, VISITOR_BODY_KIND, visitorFact, visitorFactRecord } from "../loads.js";
import {
  FACT_SENSES,
  type FactSense,
  type FactValue,
  factInWords,
  THING_FACTS_SENSED,
} from "../plain-facts.js";
import { ceilingOf, type MobilityState } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown } from "../reach.js";
import { visitorItem, visitorItemById } from "../things.js";
import { visitorWitnesses } from "../witnesses.js";

/** One fact a player learned of a thing, by the senses that told it. */
export interface ExaminedFact {
  readonly fact: string;
  readonly senses: readonly FactSense[];
  readonly value: FactValue;
  readonly words: string;
}

/** What looking closely at a thing told one player. Nothing in it says that more was left untold. */
export interface Examined {
  /** The thing by the public handle this player names it by. */
  readonly targetId: string;
  readonly name: string;
  readonly text: string;
  readonly facts: readonly ExaminedFact[];
}

/** The facts told of any thing, in the order they are told. */
const TOLD = ["mass", "size", "material", "condition", "bears", "moves"] as const;
/** Where the pack put a thing at first: told only of what nobody can have moved since. */
const PLACED = ["heldBy", "restsOn"] as const;
/** The changes after which the condition a thing began in no longer holds. */
const ALTERED: ReadonlySet<string> = new Set(["marked", "opened", "broken", "consumed"]);

type Learned = Omit<ExaminedFact, "senses"> & { readonly by: readonly FactSense[] };

/** A thing's plain facts as the world holds them now, before any sense is asked. */
function factsOf(policy: CarryingMap, thing: WorldEntity): Learned[] {
  const strength = visitorFact(policy, VISITOR_BODY_KIND, "strength");
  const tell = (fact: string, by: readonly FactSense[], value: unknown): Learned[] =>
    value === undefined ? [] : [{ fact, by, ...factInWords(fact, value as FactValue, strength) }];
  const authored = (fact: string, subject: string = thing.objectId) => {
    const record = visitorFactRecord(policy, subject, fact);
    return record?.secret ? undefined : record?.value;
  };
  const sensed = (fact: string) =>
    FACT_SENSES.filter((sense) => (THING_FACTS_SENSED[sense] as readonly string[]).includes(fact));
  // What was divided off an amount is made of what that is made of.
  const source = thing.partOf ?? thing.objectId;
  const material = visitorFactRecord(policy, source, "material")?.secret
    ? undefined
    : (thing.physics?.material ?? authored("material", source));
  const changes = useConditions(thing.useCondition);
  const altered = changes.some(({ value }) => ALTERED.has(value));
  const amount = describeAmount(policy, thing).trim();
  const fixed = ceilingOf(policy, thing.archetypeId) === "anchored";
  return [
    ...[...TOLD, ...(fixed ? PLACED : [])].flatMap((fact) =>
      tell(
        fact,
        sensed(fact),
        fact === "material"
          ? material
          : fact === "condition" && altered
            ? undefined
            : authored(fact),
      ),
    ),
    ...changes.map((change) => ({
      fact: "condition",
      by: ["sight", "touch"] as const,
      ...change,
    })),
    ...(thing.burning
      ? [
          {
            fact: "condition",
            by: ["sight", "touch"] as const,
            value: "burning",
            words: "It is burning.",
          },
        ]
      : []),
    ...(amount
      ? [
          {
            fact: "amount",
            by: ["sight", "touch"] as const,
            value: thing.resource!.quantity,
            words: amount,
          },
        ]
      : []),
    ...(canRead(policy, thing.objectId) ? tell("writing", ["sight"], authored("writing")) : []),
  ];
}

/** Whether every visitor's body knows how to read what is on a thing: anyone does, without a script. */
function canRead(policy: CarryingMap, thingId: string): boolean {
  const script = visitorFact(policy, thingId, "script");
  if (script === undefined) return true;
  const reads = visitorFact(policy, VISITOR_BODY_KIND, "reads");
  return Array.isArray(reads) && reads.includes(script);
}

/**
 * What a player learns by looking closely at the thing they name, from the world's state and the
 * pack's plain facts: only what their senses reach from where they stand and they know how to read.
 * What they cannot name there is refused as a thing that is not there is.
 */
export function examineThing(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  target: string,
):
  | { readonly ok: true; readonly objectId: ObjectId; readonly examined: Examined }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  const found = resolveVisitorTarget(policy, current, visitor, target);
  if (!found.ok) return found;
  const { objectId } = found;
  const item = visitorItemById(policy, objectId);
  const thing = current.state.entities.find((entity) => entity.objectId === objectId);
  const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
  const view = item && visitorItem(policy, visitor, item, lit);
  const inHand = current.possessions.some(
    ({ objectId: held, holder }) =>
      held === objectId && holder.kind === "persona" && holder.personaId === visitor.personaId,
  );
  // In the dark only what is in hand, or was found by touch or ear, can be told from the rest.
  if (!thing || !view || !(lit || inHand || item.discoverBy)) return unknown;
  const own = visitorFact(policy, VISITOR_BODY_KIND, "senses");
  const senses = FACT_SENSES.filter(
    (sense) =>
      (lit || sense !== "sight") &&
      (!Array.isArray(own) || own.includes(sense)) &&
      // Nobody is handled by being looked at.
      (sense === "sight" || !hasCharacter(thing)),
  );
  const facts = factsOf(policy, thing).flatMap(({ by, fact, value, words }) => {
    const told = senses.filter((sense) => by.includes(sense));
    return told.length ? [{ fact, senses: told, value, words }] : [];
  });
  const text = [
    ...(senses.includes("sight") ? [view.description] : []),
    ...(facts.length ? facts.map(({ words }) => words) : ["You notice nothing more about it."]),
  ].join(" ");
  return { ok: true, objectId, examined: { targetId: view.id, name: view.name, text, facts } };
}

/** The characters who see a visitor look closely at something: by sight, as they see a gesture. */
export function examiningWitnesses(
  state: WorldState,
  spaceId: SpaceId,
  personaId: WorldPersonaId,
  dark: boolean,
  perceivers: WorldPerceptionPolicy | undefined,
): readonly string[] {
  if (dark) return [];
  const here = visitorWitnesses(state, spaceId).arrivals;
  if (!perceivers) return here;
  const declared = new Set(perceivers.actors);
  const seen = resolveVisitorSpeechAudience(state, spaceId, personaId, "sight", perceivers.policy);
  return here.filter((id) => declared.has(id) && seen.has(id));
}

declare module "../family.js" {
  interface VisitorFamilies {
    examining: true;
  }
}

export const examiningFamily: VisitorFamily<"examining"> = { id: "examining" };
