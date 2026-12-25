import { ContractDecodeError } from "@clockgrove/contracts";
import { applyCommonsFact, type CommonsFact } from "@clockgrove/domain";
import { type CommonsAction, decideCommons } from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { offer, type VisitorOffer } from "../offers.js";
import { fieldsOf, holdsOnly, isRecord, isStringArray, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    commons: { readonly commons: CommonsAction };
  }
}

const COMMONS_ACTION_FIELDS: Readonly<Record<CommonsAction["kind"], readonly string[]>> = {
  claim: [],
  build: ["exit", "returnExit", "name", "description"],
  describe: ["spaceId", "name", "description"],
  share: ["spaceId", "personaId"],
  access: ["spaceId", "entry"],
  make: ["recipeId"],
  name: ["objectId", "name", "description"],
  propose: ["settingId", "optionId"],
  vote: ["proposalId", "choice"],
};

function decodeCommons(record: unknown): CommonsAction {
  if (isRecord(record)) {
    const { kind } = record;
    const fields = fieldsOf(COMMONS_ACTION_FIELDS, kind);
    const admit = kind === "access" && "admit" in record;
    if (
      fields &&
      Object.keys(record).length === fields.length + (admit ? 2 : 1) &&
      fields.every((field) => typeof record[field] === "string") &&
      (kind !== "access" || record.entry === "open" || record.entry === "invited") &&
      (kind !== "vote" || record.choice === "yes" || record.choice === "no") &&
      (!admit || isStringArray(record.admit))
    )
      return Object.fromEntries(
        ["kind", ...fields, ...(admit ? ["admit"] : [])].map((field) => [
          field,
          field === "admit" ? [...(record.admit as string[])] : record[field],
        ]),
      ) as CommonsAction;
  }
  throw new ContractDecodeError("command.payload.action", "expected a commons action");
}

const COMMONS_FACT_FIELDS: Readonly<Record<CommonsFact["action"], readonly string[]>> = {
  claim: ["spaceId"],
  build: ["spaceId", "fromSpaceId", "exit", "returnExit", "name", "description"],
  describe: ["spaceId", "name", "description"],
  share: ["spaceId", "sharedWith"],
  access: ["spaceId", "entry", "admitted"],
  make: ["objectId", "recipeId", "spaceId", "name", "description", "consumed"],
  name: ["objectId", "name", "description"],
  propose: ["proposalId", "settingId", "optionId"],
  vote: ["proposalId", "choice", "outcome", "settingId", "optionId"],
};

const COMMONS_CHOICES: readonly unknown[] = ["yes", "no"];
const COMMONS_OUTCOMES: readonly unknown[] = ["open", "passed", "failed"];

function commonsFact(record: unknown): CommonsFact | undefined {
  if (!isRecord(record)) return undefined;
  const fields = fieldsOf(COMMONS_FACT_FIELDS, record.action);
  if (
    fields &&
    typeof record.personaId === "string" &&
    Object.keys(record).length === fields.length + 2 &&
    fields.every((field) =>
      field === "admitted"
        ? isStringArray(record[field])
        : field === "consumed"
          ? Array.isArray(record[field]) &&
            (record[field] as unknown[]).every(
              (entry) =>
                entry !== null &&
                typeof entry === "object" &&
                Object.keys(entry).length === 2 &&
                typeof (entry as { material?: unknown }).material === "string" &&
                Number.isSafeInteger((entry as { quantity?: unknown }).quantity),
            )
          : typeof record[field] === "string" &&
            (field !== "choice" || COMMONS_CHOICES.includes(record[field])) &&
            (field !== "outcome" || COMMONS_OUTCOMES.includes(record[field])),
    )
  )
    return record as unknown as CommonsFact;
  return undefined;
}

export const commonsFamily: VisitorFamily<"commons"> = {
  id: "commons",
  // Last of the families that share its command: an action none of them knows is refused as one of its.
  order: 1,
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode: ({ payload }) =>
    holdsOnly(payload, "action") ? joined({ commons: decodeCommons(payload.action) }) : undefined,
  // Building, describing and naming take words the player composes, which no list can hold.
  offers({ act, policy, state, people, personaId, spaceId }) {
    const rules = policy.commons;
    if (!rules) return [];
    const roles = act.request.authorityDecision.inputs.roles.map(String);
    const open = (
      action: CommonsAction & Readonly<Record<string, string>>,
      says: string,
    ): VisitorOffer[] =>
      decideCommons(policy, state.commons, { personaId, roles, spaceId }, action).ok
        ? [offer(action, says, VISITOR_COMMONS, { action })]
        : [];
    const setting = (settingId: string, optionId: string) => {
      const found = rules.settings.find(({ id }) => id === settingId);
      return `${found?.name ?? settingId} to ${found?.options.find(({ id }) => id === optionId)?.label ?? optionId}`;
    };
    const owned = (state.commons?.owners ?? []).flatMap(({ spaceId: id, personaIds }) =>
      personaIds.includes(personaId)
        ? [{ id, name: policy.spaces.find((space) => space.id === id)?.name ?? id }]
        : [],
    );
    return [
      ...open({ kind: "claim" }, "claim this place as your own"),
      ...owned.flatMap(({ id, name }) => [
        ...people.flatMap((person) =>
          open(
            { kind: "share", spaceId: id, personaId: person.id },
            `share ${name} with ${person.name}`,
          ),
        ),
        ...open({ kind: "access", spaceId: id, entry: "open" }, `open ${name} to everyone`),
        ...open(
          { kind: "access", spaceId: id, entry: "invited" },
          `let only those you invite into ${name}`,
        ),
      ]),
      ...rules.recipes.flatMap(({ id, name }) =>
        open({ kind: "make", recipeId: id }, `make ${name} from the town's materials`),
      ),
      ...rules.settings.flatMap(({ id, options }) =>
        options.flatMap((option) =>
          open(
            { kind: "propose", settingId: id, optionId: option.id },
            `propose changing ${setting(id, option.id)}`,
          ),
        ),
      ),
      ...(state.commons?.proposals ?? []).flatMap(({ proposalId, settingId, optionId }) =>
        (["yes", "no"] as const).flatMap((choice) =>
          open(
            { kind: "vote", proposalId, choice },
            `vote ${choice} on changing ${setting(settingId, optionId)}`,
          ),
        ),
      ),
    ];
  },
  reads: () => ({}),
  run(act, { commons }) {
    const { policy, state, personaId, spaceId } = act;
    const roles = act.request.authorityDecision.inputs.roles.map(String);
    const decision = decideCommons(policy, state.commons, { personaId, roles, spaceId }, commons);
    return recordFact(
      act,
      decision.ok
        ? { ok: true, state: { ...state, commons: decision.commons }, fact: decision.fact }
        : decision,
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, commonsFact, (at, fact) => ({
        ...at,
        commons: applyCommonsFact(at.commons, fact),
      })),
  },
};
