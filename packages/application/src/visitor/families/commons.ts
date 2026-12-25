import { ContractDecodeError } from "@clockgrove/contracts";
import { applyWorldCommonsFact, type CommonsFact, spaceOccupied } from "@clockgrove/domain";
import { type CommonsAction, decideCommons } from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { fieldsOf, holdsOnly, isRecord, isStringArray, joined, termed } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    commons: { readonly commons: CommonsAction };
  }
}

const COMMONS_ACTION_FIELDS: Readonly<Record<CommonsAction["kind"], readonly string[]>> = {
  claim: [],
  keep: [],
  release: ["spaceId"],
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
  keep: ["spaceId"],
  release: ["spaceId", "standing"],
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
const COMMONS_STANDINGS: readonly unknown[] = ["stays", "clears"];

function commonsFact(record: unknown): CommonsFact | undefined {
  if (!isRecord(record)) return undefined;
  const fields = fieldsOf(COMMONS_FACT_FIELDS, record.action);
  const tends = record.action === "build" && "tends" in record;
  if (
    fields &&
    typeof record.personaId === "string" &&
    Object.keys(record).length ===
      fields.length + 2 + ("term" in record ? 1 : 0) + (tends ? 1 : 0) &&
    termed(record) &&
    (!tends || record.tends === true) &&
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
            (field !== "standing" || COMMONS_STANDINGS.includes(record[field])) &&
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
  reads: () => ({}),
  run(act, { commons }) {
    const { policy, state, personaId, spaceId } = act;
    const roles = act.request.authorityDecision.inputs.roles.map(String);
    const decision = decideCommons(
      policy,
      state.commons,
      { personaId, roles, spaceId },
      commons,
      (id) => spaceOccupied(state, id),
    );
    return recordFact(
      act,
      decision.ok
        ? { ok: true, state: applyWorldCommonsFact(state, decision.fact), fact: decision.fact }
        : decision,
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, commonsFact, applyWorldCommonsFact),
  },
};
