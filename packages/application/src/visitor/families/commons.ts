import { ContractDecodeError, type SpaceId } from "@clockgrove/contracts";
import {
  applyWorldCommonsFact,
  type CommonsFact,
  recipeAllowance,
  spaceOccupied,
  visitorKey,
} from "@clockgrove/domain";
import {
  type CommonsAction,
  decideCommons,
  visitorRoomSight,
  visitorsOf,
} from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { namedPlayers } from "../exclusion.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { roomMatches } from "../names.js";
import { offer, offersFrom, type VisitorOffer } from "../offers.js";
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
  exclude: ["spaceId", "personaId"],
  unexclude: ["spaceId", "personaId"],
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
  build: ["spaceId", "fromSpaceId", "exit", "returnExit", "name", "description", "descriptionBy"],
  describe: ["spaceId", "name", "description", "descriptionBy"],
  share: ["spaceId", "sharedWith"],
  exclude: ["spaceId", "targetId", "entrySpaceId"],
  unexclude: ["spaceId", "targetId"],
  access: ["spaceId", "entry", "admitted"],
  make: ["objectId", "recipeId", "spaceId", "name", "description", "consumed"],
  name: ["objectId", "name", "description", "descriptionBy"],
  propose: [
    "at",
    "electorate",
    "needed",
    "closesAt",
    "cooldownMs",
    "proposalId",
    "settingId",
    "optionId",
  ],
  vote: ["at", "proposalId", "choice", "outcome", "settingId", "optionId"],
};

const COMMONS_CHOICES: readonly unknown[] = ["yes", "no"];
const COMMONS_OUTCOMES: readonly unknown[] = ["open", "passed", "failed"];
const COMMONS_STANDINGS: readonly unknown[] = ["stays", "clears"];

function commonsFact(record: unknown): CommonsFact | undefined {
  if (!isRecord(record)) return undefined;
  const fields = fieldsOf(COMMONS_FACT_FIELDS, record.action);
  const timed = record.action === "make" && "renewsAt" in record;
  const tends = record.action === "build" && "tends" in record;
  if (
    fields &&
    typeof record.personaId === "string" &&
    Object.keys(record).length ===
      fields.length + 2 + ("term" in record ? 1 : 0) + (tends ? 1 : 0) + (timed ? 1 : 0) &&
    (!timed || typeof record.renewsAt === "string") &&
    termed(record) &&
    (!tends || record.tends === true) &&
    fields.every((field) =>
      field === "needed" || field === "cooldownMs"
        ? Number.isSafeInteger(record[field])
        : field === "admitted" || field === "electorate"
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
  offers: offersFrom(({ act, policy, state, people, personaId, spaceId }) => {
    const rules = policy.commons;
    if (!rules) return [];
    const roles = act.request.authorityDecision.inputs.roles.map(String);
    const actor = {
      personaId,
      roles,
      spaceId,
      world: state,
      now: state.simulationTime,
      visitors: state.visitors ?? [],
      ...(state.games && { games: state.games }),
    };
    const open = (
      action: CommonsAction & Readonly<Record<string, string>>,
      says: string,
    ): VisitorOffer[] =>
      decideCommons(policy, state.commons, actor, action).ok
        ? [offer(action, says, VISITOR_COMMONS, { action })]
        : [];
    const setting = (settingId: string, optionId: string) => {
      const found = rules.settings.find(({ id }) => id === settingId);
      return `${found?.name ?? settingId} to ${found?.options.find(({ id }) => id === optionId)?.label ?? optionId}`;
    };
    // Judged with stand-in words: the player's own are judged when the act is played.
    const NAME = { name: "a name", description: "a description" };
    const composed = (
      action: CommonsAction,
      told: VisitorOffer["act"],
      says: string,
      what: string,
      ways: VisitorOffer["asks"] = {},
    ) =>
      decideCommons(policy, state.commons, actor, action).ok
        ? [
            offer(
              told,
              says,
              VISITOR_COMMONS,
              { action: told },
              {
                ...ways,
                name: { kind: "words", says: `the name of ${what}` },
                description: { kind: "words", says: `what ${what} is like` },
              },
            ),
          ]
        : [];
    // A way in that no exit here is called, so only the player's own name for it can be taken.
    const ways = new Set(
      policy.spaces.find(({ id }) => id === spaceId)?.exits.map((exit) => exit.name),
    );
    const wayIn = Array.from({ length: ways.size + 1 }, (_, at) => `way in ${at}`).find(
      (name) => !ways.has(name),
    )!;
    const admitted = (id: string) =>
      state.commons?.rooms.find((room) => room.spaceId === id)?.admitted ?? [];
    const others = people.filter(({ id }) => id !== personaId);
    const placeName = (id: string) =>
      visitorRoomSight(policy, id, state, act.senses).visible
        ? (policy.spaces.find((space) => space.id === id)?.name ?? id)
        : "this place";
    const owned = (state.commons?.owners ?? []).flatMap(({ spaceId: id, personaIds }) =>
      personaIds.includes(personaId) ? [{ id, name: placeName(id) }] : [],
    );
    return [
      ...open({ kind: "claim" }, "claim this place as your own"),
      ...open({ kind: "keep" }, "tend this place, so your claim on it goes on"),
      ...composed(
        { kind: "build", exit: wayIn, returnExit: "a way back", ...NAME },
        { kind: "build" },
        "build a new room that opens off this place",
        "the new room",
        {
          exit: { kind: "words", says: "the name of the way into the new room" },
          returnExit: { kind: "words", says: "the name of the way back out of it" },
        },
      ),
      ...owned.flatMap(({ id, name }) => [
        ...open({ kind: "release", spaceId: id }, `give up ${name}, so you own it no longer`),
        ...others.flatMap((person) =>
          open(
            { kind: "exclude", spaceId: id, personaId: person.id },
            `keep ${person.name} out of ${name} and put them outside if inside`,
          ),
        ),
        ...(state.commons?.owners.find((owner) => owner.spaceId === id)?.excluded ?? []).flatMap(
          (target) =>
            open(
              { kind: "unexclude", spaceId: id, personaId: target },
              `lift the exclusion of ${people.find((p) => p.id === target)?.name ?? target} from ${name}`,
            ),
        ),
        ...people.flatMap((person) =>
          open(
            { kind: "share", spaceId: id, personaId: person.id },
            `share ${name} with ${person.name}`,
          ),
        ),
        ...open({ kind: "access", spaceId: id, entry: "open" }, `open ${name} to everyone`),
        // Those already invited may be nowhere this look names, so ending them all names nobody.
        ...(admitted(id).length &&
        decideCommons(policy, state.commons, actor, {
          kind: "access",
          spaceId: id,
          entry: "invited",
          admit: [],
        }).ok
          ? [
              {
                ...offer(
                  { kind: "access", spaceId: id, entry: "invited", admit: "" },
                  `take back every invitation into ${name}, and let only its owners in`,
                  VISITOR_COMMONS,
                  { action: { kind: "access", spaceId: id, entry: "invited", admit: [] } },
                ),
                // Only the invitations it was chosen on: one given since is not theirs to lose.
                invited: { spaceId: id, personaIds: admitted(id) },
              },
            ]
          : []),
        ...(others.length && open({ kind: "access", spaceId: id, entry: "invited" }, "").length
          ? [
              {
                ...offer(
                  { kind: "access", spaceId: id, entry: "invited" },
                  `change which people are invited into ${name}, and let only them in`,
                  VISITOR_COMMONS,
                  { action: { kind: "access", spaceId: id, entry: "invited" } },
                  {
                    admit: {
                      kind: "some",
                      says: "who is invited",
                      of: others.map((person) => ({
                        value: person.id,
                        asks: `After the action, is ${person.name} invited? They are ${admitted(id).includes(person.id) ? "" : "not "}invited now, which stands unless the action changes it.`,
                      })),
                      // Those this look does not name stay as they are.
                      keep: admitted(id).filter(
                        (one) => !others.some((person) => person.id === one),
                      ),
                      orNone: true,
                    },
                  },
                ),
                // The whole list is written again, so it must still be the one they were asked about.
                invited: { spaceId: id, personaIds: admitted(id) },
              },
            ]
          : []),
        ...open(
          { kind: "access", spaceId: id, entry: "invited" },
          `let only those already invited into ${name}`,
        ),
        ...composed(
          { kind: "describe", spaceId: id, ...NAME },
          { kind: "describe", spaceId: id },
          `give ${name} a new name and description`,
          "the place",
        ),
      ]),
      ...rules.recipes.flatMap((recipe) => {
        const allowance = recipeAllowance(recipe, state, personaId);
        const detail = allowance
          ? ` (${allowance.remaining} left, renews at simulation time ${allowance.renewsAt} ms)`
          : "";
        return open(
          { kind: "make", recipeId: recipe.id },
          `make ${recipe.name} from the world's materials${detail}`,
        );
      }),
      ...(state.commons?.objects ?? []).flatMap(({ objectId, name }) =>
        composed(
          { kind: "name", objectId, ...NAME },
          { kind: "name", objectId },
          `give ${name}, which you made, a new name and description`,
          "the thing",
        ),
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
  }),
  // A room given up is read whole from anywhere: one something lies in does not clear.
  reads({ payload }, place) {
    const { kind, spaceId } = payload.action as Readonly<Record<string, unknown>>;
    if (kind === "exclude" || kind === "unexclude") return undefined;
    // The electorate includes eligible people in every room.
    if (kind === "propose") return undefined;
    return kind === "release" && typeof spaceId === "string"
      ? { spaces: roomMatches(place, spaceId).map((room) => room.id as SpaceId) }
      : {};
  },
  run(act, { commons }) {
    const { policy, state, personaId, spaceId } = act;
    const roles = act.request.authorityDecision.inputs.roles.map(String);
    const targets =
      commons.kind === "exclude" || commons.kind === "unexclude"
        ? namedPlayers(visitorsOf(state), commons.personaId)
        : [];
    if (commons.kind === "exclude" || commons.kind === "unexclude") {
      if (!targets[0])
        return recordFact(act, {
          ok: false,
          code: "unknown-player",
          reason: "Name one player in this world.",
        });
      commons = { ...commons, personaId: targets[0].personaId };
    }
    const targetPositions = targets.flatMap(
      (body) => body.spaceId ?? body.steppedOut?.returnTo ?? [],
    );
    const decision = decideCommons(
      policy,
      state.commons,
      {
        personaId,
        roles,
        spaceId,
        targetPositions,
        world: state,
        now: state.simulationTime,
        visitors:
          commons.kind === "propose" && act.locked.visitorRoles
            ? (state.visitors ?? []).map((body) => ({
                personaId: body.personaId,
                activity: body.activity,
                roles: act.locked.visitorRoles?.[visitorKey(body)] ?? [],
              }))
            : (state.visitors ?? []),
        ...(state.games && { games: state.games }),
      },
      commons,
      (id) => spaceOccupied(state, id),
    );
    if (!decision.ok) return recordFact(act, decision);
    const { action } = decision.fact;
    const fact =
      action === "build" || action === "describe" || action === "name"
        ? { ...decision.fact, descriptionBy: act.principalId }
        : decision.fact;
    const step = recordFact(act, { ok: true, state: applyWorldCommonsFact(state, fact), fact });
    return commons.kind === "exclude" ? act.putOutside(act, step, targets, commons.spaceId) : step;
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, commonsFact, applyWorldCommonsFact),
  },
};
