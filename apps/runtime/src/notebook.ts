// A player's notebook (issue 1989, docs/protocols/notebook.md): what they perceived and what they were
// told, read out of the journal by the rules of their own feed. Nothing is kept beside the journal, so
// the notebook has what the record in play has: it is there after a restart, and an act an undo took
// out of play is not in it.

import {
  type ArtifactStore,
  AuthorizationRefusedError,
  type StoredEvent,
  withBrought,
} from "@clockgrove/application";
import {
  FLASHBACK_BOUNDS,
  type JournaledSource,
  NO_SCENE_INTEREST,
  type NotebookEntry,
  type NotebookPage,
  type NotebookSource,
  type NotebookSubject,
  type NotebookTeller,
  type SceneSpaceDescription,
  sentenceName,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type Holder, isCharacter } from "@clockgrove/domain";
import {
  commonsVisitorMap,
  isSightless,
  playerMap,
  sensesOf,
  usesVisitorSenses,
  type VisitorMap,
  visitorBodySenses,
  visitorDark,
  visitorItem,
  visitorNames,
  visitorsOf,
  withAmounts,
} from "@clockgrove/kernel";
import {
  eventPlaces,
  type HydratedWorldOwner,
  keepsNotebook,
  mayRestore,
  type OwnAnswer,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  playerStays,
  recordGuestVisit,
  visitorAnswers,
  visitorBrought,
  visitorSince,
  visitsToRooms,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { DamageHistory } from "./damage-history.js";
import { listeningText } from "./listening-text.js";
import { type ReplayBudget, sceneHistory } from "./scene-perception-history.js";
import {
  DANGER,
  DELIVERY,
  HOLDING_ALONE,
  installedPerceptionPolicy,
  quotation,
  ROUND_ALONE,
  readScenePerceptions,
} from "./scene-perceptions.js";
import { type StayHistory, sceneInputs, stayHistory } from "./stay-history.js";
import type { RuntimeScope } from "./types.js";
import { behaviorPolicyOf, visitorPolicyOf } from "./visitors.js";
import { publicVisitor, worldAuthorization } from "./world-commands.js";

/** Events one step of a page covers: as many as any catch-up may replay. */
const WINDOW = BigInt(FLASHBACK_BOUNDS.catchUpEvents);
/** Decision: a page goes back over this many windows for a first entry before it asks to be asked again. */
const WINDOWS = 5;
/**
 * Decision: the events one page may replay, those before each step's own included: what all its steps take
 * with a snapshot as near as any catch-up expects one. A page that has replayed that many ends early, and a
 * step whose nearest start is further back than all of it is read without what only a replay shows.
 */
const REPLAYED = BigInt(2 * WINDOWS * FLASHBACK_BOUNDS.catchUpEvents);
/** Decision: as many entries as a page may hold, so a storyteller can read one whole. */
const ENTRIES = 100;

export interface NotebookQuery {
  /** The id or name of a person, place or thing. */
  readonly about?: string;
  readonly thing?: string;
  readonly damage?: true;
  readonly firsthand?: true;
  /** Only entries before this place: a page's `earlier`. */
  readonly before?: NotebookPlace;
}

/** A place between a notebook's entries, with an optional stay prefix and an offset within one event. */
export interface NotebookPlace {
  /** Zero-based stay in journal order. */
  readonly stay?: number;
  /** Entries of the events before this one are before it. */
  readonly sequence: bigint;
  /**
   * Of what the player's own acts told them at the last such event, only so many entries are: when they are
   * too many for one page. What a replay shows there is not counted, as it may show it to one page only.
   */
  readonly answers?: number;
}

/** The place `earlier` gave, or undefined when it can't have given it. */
export function notebookPlace(earlier: string): NotebookPlace | undefined {
  const [, stay, sequence, answers] =
    /^(?:(\d+):)?(\d{1,18})(?:\.(\d{1,9}))?$/u.exec(earlier) ?? [];
  if (sequence === undefined || (stay && !Number.isSafeInteger(Number(stay)))) return undefined;
  return {
    ...(stay && { stay: Number(stay) }),
    sequence: BigInt(sequence),
    ...(answers && { answers: Number(answers) }),
  };
}

interface Written {
  /** A direct target may itself be a person (for example, a shove). */
  readonly handledId?: string;
  readonly sequence: bigint;
  /**
   * Of an entry told by the player's own act: how many such stand before it at the same event, whatever was
   * asked about. They are read from receipts, so every page counts them alike.
   */
  readonly nth?: number;
  readonly entry: NotebookEntry;
  /** The sources given in it, before it is known whether the player heard all of each. */
  readonly given?: readonly JournaledSource[];
}

/** What one stretch of the record showed the player. */
interface Shown {
  readonly written: readonly Written[];
  /** The events of the characters' lines they heard. */
  readonly heard: ReadonlySet<string>;
  /** What the places they came into, or stood in where it was not dark, were called then. */
  readonly rooms: ReadonlyMap<string, string>;
  /** Only a replay shows most of it, and there was none. */
  readonly gap: boolean;
}

/** What a place is called to a player in the dark. */
const DARK = "Darkness";

const NO_NOTEBOOK = {
  ok: false,
  code: "no-notebook",
  reason: "Players have no notebook in this world.",
} as const;

/** Whether `text` has `name` in it as whole words. */
function names(text: string, name: string): boolean {
  const literal = name.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** People, places and things by the ids and names this player's own senses show them by. */
class Known {
  readonly #player: (id: string) => ReturnType<typeof publicVisitor>;
  readonly #items = new Map<string, NotebookSubject>();
  /** The places they have seen, by what each was called then: in the dark none has its name. */
  readonly #seen = new Map<string, string>();
  readonly #nameOf: (id: string) => { readonly name: string } | undefined;
  readonly place: (id: string) => NotebookSubject | undefined;

  constructor(
    private readonly policy: VisitorMap,
    { document: { state } }: HydratedWorldOwner,
    visitor: NonNullable<Parameters<typeof sensesOf>[1]>,
  ) {
    this.#player = (id) => publicVisitor(state, id);
    const senses = sensesOf(visitorsOf(state), visitor);
    const observer = usesVisitorSenses(policy)
      ? { policy, personaId: visitor.personaId, senses }
      : undefined;
    const people = new Set<string>(
      state.entities.filter(isCharacter).map(({ objectId }) => objectId),
    );
    for (const items of [policy.entities, policy.brought ?? [], policy.heaps ?? []])
      for (const item of items) {
        const shown = visitorItem(policy, observer, item, true);
        const kind = people.has(item.id) ? "person" : "thing";
        if (shown) this.#items.set(shown.id, { kind, id: shown.id, name: shown.name });
      }
    this.#nameOf = (id) => {
      if (!policy.spaces.some((one) => one.id === id)) return undefined;
      const { spaces } = commonsVisitorMap(
        policy,
        state.commons,
        visitor.personaId,
        state.simulationTime,
        id as Parameters<typeof commonsVisitorMap>[4],
      );
      return spaces.find((one) => one.id === id);
    };
    const sightless = isSightless(policy);
    this.place = (id) => {
      const space = this.#nameOf(id);
      if (!space) return undefined;
      const name = sightless
        ? "Somewhere"
        : (this.#seen.get(id) ?? (visitorDark(policy, id, state, senses) ? DARK : space.name));
      return { kind: "place", id, name };
    };
  }

  /** Begins another stretch of the record, where what they see later is not yet seen. */
  begin(): void {
    this.#seen.clear();
  }

  cameInto({ spaceId, name }: Pick<SceneSpaceDescription, "spaceId" | "name">): void {
    if (name !== DARK) this.#seen.set(spaceId, name);
  }

  stoodIn(id: string): NotebookSubject | undefined {
    const name = this.#seen.has(id) ? undefined : this.#nameOf(id)?.name;
    if (name !== undefined) this.#seen.set(id, name);
    return this.place(id);
  }

  /** What the player was shown as `name`, which stays a thing when their senses no longer reach it. */
  shown({ id, name }: { readonly id: string; readonly name: string }): NotebookSubject {
    return this.item(id) ?? { kind: "thing", id, name };
  }

  item(id: string | undefined): NotebookSubject | undefined {
    return id === undefined ? undefined : this.#items.get(id);
  }

  /** A character as whoever told something. */
  teller(id: string | undefined): NotebookTeller | undefined {
    const known = this.item(id);
    return known && { id: known.id, name: known.name, kind: "inhabitant" };
  }

  player(personaId: string): NotebookSubject {
    const { id, name } = this.#player(personaId);
    return { kind: "person", id, name };
  }

  /** Whoever took part in something: another player, or a character by the name their senses show. */
  person(one: Holder): NotebookSubject | undefined {
    return one.kind === "persona" ? this.player(one.personaId) : this.item(one.objectId);
  }

  /** Whoever a source's own words name as having told it. */
  source({
    way,
    saidIn: _saidIn,
    endsClaim: _endsClaim,
    ...source
  }: JournaledSource): NotebookSource {
    const from =
      way === "told"
        ? [...this.#items.values()].find(
            ({ kind, name }) => kind === "person" && source.words.startsWith(`${name} told me`),
          )
        : undefined;
    return { ...source, way, ...(from && { from }) };
  }

  knowHow(id: string): string {
    return this.policy.knowHow?.find((one) => one.id === id)?.name ?? id;
  }

  /** Whether an entry is about what the player asked for by id or name, or its words name it. */
  concerns(
    asked: string,
    /** What an entry calls it, when one is about it. */
    seen: NotebookSubject | undefined,
  ): (entry: NotebookEntry) => boolean {
    const known = seen ?? this.item(asked) ?? this.place(asked);
    const name = known?.name ?? asked;
    const same = (one: NotebookSubject) =>
      one.id === asked || (!known && one.name.toLowerCase() === asked.toLowerCase());
    // A generic name shared by every unseen place identifies none of them.
    const unnamed = known?.kind === "place" && (isSightless(this.policy) || name === DARK);
    const named = unnamed ? () => false : (text: string) => names(text, name);
    return (entry) => entry.about.some(same) || named(entry.text);
  }
}

const subjects = (...found: readonly (NotebookSubject | undefined)[]) => [
  ...new Map(found.flatMap((one) => (one ? [[one.id, one] as const] : []))).values(),
];

const teller = ({ id, name }: NotebookTeller): NotebookSubject => ({ kind: "person", id, name });

/** What a visitor's own act told them: only what its answer already said to them. */
function answered(known: Known, { eventId, simulationTime, value, ruling }: OwnAnswer) {
  const { answer, examined, found, learned, sounds, visitorSpaceId } = value as {
    readonly answer?: {
      readonly characterId?: string;
      readonly outcome?: string;
      readonly reason?: string;
    };
    readonly examined?: {
      readonly targetId: string;
      readonly name: string;
      readonly article?: string;
      readonly text: string;
    };
    readonly found?: readonly {
      readonly id: string;
      readonly name: string;
      readonly article?: string;
    }[];
    readonly learned?: readonly string[];
    readonly sounds?: readonly string[];
    readonly visitorSpaceId?: string;
  };
  const here = visitorSpaceId === undefined ? undefined : known.place(visitorSpaceId);
  const perceived = (
    text: string,
    ...about: (NotebookSubject | undefined)[]
  ): Extract<NotebookEntry, { kind: "perceived" }> => ({
    kind: "perceived",
    eventId,
    at: simulationTime.toString(),
    text,
    about: subjects(...about, here),
  });
  const entries: NotebookEntry[] = [];
  if (examined) {
    const { targetId: id, name, text } = examined;
    entries.push(
      perceived(
        `You look closely at ${sentenceName(examined)}. ${text}`,
        known.shown({ id, name }),
      ),
    );
  }
  if (sounds && (sounds.length || found?.length))
    entries.push({
      ...perceived(
        listeningText(sounds, found ?? []),
        ...(found ?? []).map((one) => known.shown(one)),
      ),
      heard: true,
    });
  else if (found?.length)
    entries.push(
      perceived(
        `You find: ${found.map((one) => sentenceName(one)).join(", ")}.`,
        ...found.map((one) => known.shown(one)),
      ),
    );
  if (ruling) entries.push(perceived(ruling));
  // What a character taught is told by the lesson itself.
  if (learned?.length && !answer)
    entries.push(perceived(`You learn ${learned.map((id) => known.knowHow(id)).join(", ")}.`));
  // Word of an order is told by its own event, which also names who brought it.
  if (answer?.reason && answer.outcome !== "heard") {
    const by = known.teller(answer.characterId);
    const { reason } = answer;
    entries.push(
      by
        ? {
            ...perceived(`Told by ${by.name}: ${quotation(reason)}`, teller(by)),
            kind: "told",
            by,
            said: reason,
          }
        : perceived(reason),
    );
  }
  return entries;
}

/** A page of the caller's notebook, or why this world gives them none. */
export async function readNotebook(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  original: RuntimeScope,
  requester: TrustedExecutionContext,
  { about, before, thing, damage, firsthand }: NotebookQuery,
): Promise<NotebookPage | typeof NO_NOTEBOOK> {
  const { principalId } = requester;
  if (!requester.personaId || !requester.worldMembershipId)
    throw new AuthorizationRefusedError("only a visitor has a notebook");
  const authorization = worldAuthorization(requester);
  const installed = await reader.installedResources(authorization, original, "policies");
  const policies = installed.resources.map(({ content, path }) => decodeResource(content, path));
  const policy = visitorPolicyOf(policies);
  if (
    !policy ||
    (!damage &&
      thing === undefined &&
      !(await keepsNotebook(client, authorization, original, policy.notebook)))
  )
    return NO_NOTEBOOK;
  const behavior = behaviorPolicyOf(policies);
  const load = async (target: RuntimeScope) => {
    if (target.timelineId.startsWith("branch:")) return reader.hydrate(authorization, target);
    const state = (await reader.stayStates(authorization, target, [target.spaceId])).get(
      target.spaceId,
    );
    if (!state) throw new Error("Missing notebook place");
    return state;
  };
  const current = await load(original);
  const stays =
    behavior?.places && thing === undefined && !damage
      ? await playerStays(client, authorization, {
          ...original,
          partitionId: current.partitionId,
          personaId: requester.personaId,
          worldMembershipId: requester.worldMembershipId,
        })
      : [];
  const index = before?.stay ?? Math.max(0, stays.length - 1);
  const stay = stays[index];
  if (before?.stay !== undefined && !stay) return { version: 1, entries: [] };
  const personaId = stay?.personaId ?? requester.personaId;
  const worldMembershipId = stay?.worldMembershipId ?? requester.worldMembershipId;
  const spaceId = stay?.spaceId ?? original.spaceId;
  const scope = { ...original, spaceId };
  const context = { ...requester, spaceId, worldMembershipId, personaId };
  const stored = spaceId === original.spaceId ? current : await load(scope);
  const head = stay?.through ?? stored.coveredHeadSequence;
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const caller = {
    ...authorization,
    callerKind: context.callerKind,
    authentication: context.authentication,
  };
  const since = stay?.from ?? (await visitorSince(client, caller, place));
  if (since === undefined) return { version: 1, entries: [] };
  const { state } = stored.document;
  const facts = await reader.installedFacts(authorization, scope, installed);
  const map = playerMap(
    { ...withBrought(policy, await visitorBrought(client, caller, place, head)), facts },
    state,
    context,
  );
  let account: Pick<NotebookPage, "changes" | "shows"> = {};
  const word = thing ?? about;
  /** The one thing here a look now calls by the word asked for, also by a handle issued for a clash. */
  const chosen =
    word === undefined
      ? undefined
      : visitorNames(
          withAmounts(map, behavior?.amounts, state),
          { state, possessions: visitorsOf(state).held() },
          {
            personaId,
            senses: sensesOf(visitorsOf(state), { principalId, worldMembershipId, personaId }),
          },
          spaceId,
        ).choices.find(({ id }) => id === word);
  let handle: string | undefined = chosen?.original;
  if (thing !== undefined || damage) {
    const starter =
      !firsthand &&
      (await withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
        mayRestore(client, scope, []),
      ));
    const history = new DamageHistory(
      { ...map, ...(behavior?.amounts && { amounts: behavior.amounts }) },
      { principalId, worldMembershipId, personaId },
      starter,
      state,
      visitorBodySenses(map).includes("sight"),
      installedPerceptionPolicy(installed),
      firsthand,
      chosen?.entity.objectId,
    );
    // The feed passes over what nobody would be told of, such as a count that changed.
    const unshown: Parameters<DamageHistory["visit"]>[0][] = [];
    const settle = (shown?: StoredEvent) => {
      for (const step of unshown.splice(0)) if (step.event !== shown) history.visit(step, thing);
    };
    for await (const step of sceneHistory(
      client,
      { ...authorization, privacyCeiling: { version: 1, allowedCategories: ["public_scene"] } },
      place,
      stored.packContentHash,
      "origin",
      head,
      { describe: false, cues: [], ...(artifacts && { artifacts }) },
      () => settle(),
      (event, before, state) => {
        if (before !== state) unshown.push({ event, before, state, kernelEvent: undefined });
      },
    )) {
      if (!step) return { version: 1, entries: [], partial: true };
      settle(step.event);
      history.visit(step, thing);
    }
    account = history.answer(thing);
    if (thing !== undefined) handle = history.handleOf(thing);
    if (damage || firsthand) return { version: 1, entries: [], ...account };
  }
  const inputs = scope.timelineId.startsWith("branch:")
    ? undefined
    : await sceneInputs(client, context, scope, [place], facts);
  // A page may reconstruct many arrivals in the same room. Read each
  // carryover once, preserving the writing order the room look uses.
  const rooms = [
    ...new Set(
      policy.games?.flatMap((game) =>
        game.endings.flatMap((ending) => ending.carryover?.space ?? []),
      ),
    ),
  ];
  const writings = new Map<string, string[]>();
  if (rooms.length) {
    const { rows } = await withClientTransaction(client, { authorization }, () =>
      client.query(
        `SELECT room, ARRAY(SELECT words FROM clockgrove.read_game_writings($1,$2,$3,$4,room) AS words) AS lines
       FROM unnest($5::text[]) AS room`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, rooms],
      ),
    );
    for (const row of rows as { room: string; lines: string[] }[])
      writings.set(row.room, row.lines);
  }
  const asked = handle ?? about;
  const known = new Known(withAmounts(map, behavior?.amounts, state), stored, {
    principalId,
    worldMembershipId,
    personaId,
  });

  /**
   * What the events after `after`, through `through`, showed the player, by a replay of no more than
   * `replay` has left.
   */
  const show = async (
    after: bigint,
    through: bigint,
    replay: ReplayBudget,
    stay?: StayHistory,
  ): Promise<Shown> => {
    const written: Written[] = [];
    const heard = new Set<string>();
    const rooms = new Map<string, string>();
    const { frames } = await readScenePerceptions(
      client,
      reader,
      context,
      {
        principalId,
        acknowledgedRevision: null,
        connectionVersion: 1,
        audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
      },
      {
        after,
        ...(inputs && { inputs }),
        policies: installed,
        ...(stay && { stay }),
        stored,
        describe: false,
        cues: [],
        ...(artifacts && { artifacts }),
        notebook: {
          writings,
          through,
          facts,
          replay,
          ...(thing !== undefined && {
            handled(
              event: StoredEvent,
              item: { id: string; name: string },
              verb: string,
              other?: { id: string; name: string },
            ) {
              written.push({
                sequence: event.partitionSequence,
                handledId: item.id,
                entry: {
                  kind: "perceived",
                  eventId: event.eventId,
                  at: event.simulationTime.toString(),
                  text: `${verb} ${sentenceName(item)}${other ? ` with ${sentenceName(other)}` : ""}.`,
                  about: subjects(known.shown(item), other && known.shown(other)),
                },
              });
            },
          }),
          stoodIn(id) {
            const { name } = known.stoodIn(id) ?? {};
            if (name !== undefined) rooms.set(id, name);
          },
          arrived(event: StoredEvent, room, sees) {
            if (sees) known.cameInto(room);
            const { name, description, entities, spaceId } = room;
            if (sees && name !== DARK) rooms.set(spaceId, name);
            const here = entities.map((one) => sentenceName(one)).join(", ");
            written.push({
              sequence: event.partitionSequence,
              entry: {
                kind: "perceived",
                eventId: event.eventId,
                at: event.simulationTime.toString(),
                text: `You come into ${sentenceName(room)}. ${description}${here && ` ${sees ? "You see" : "Here with you"}: ${here}.`}`,
                about: subjects(known.place(spaceId), ...entities.map((one) => known.shown(one))),
              },
            });
          },
        },
        guestEvidence: {
          joined() {},
          perceived(frame, sequence, source, category, subject, resident, people = []) {
            const full = frame.detailLevel === "full" ? frame : undefined;
            const noted = {
              eventId: source.eventId,
              at: frame.simulationTime.toString(),
            };
            const here = known.place(frame.spaceId);
            const others = people.map((one) => known.person(one));
            const spoken = full?.speech;
            const by: NotebookTeller | undefined = resident
              ? { id: resident.id, name: resident.name, kind: "inhabitant" }
              : spoken && spoken.kind !== "emote"
                ? (source.residentSpeaker ?? publicVisitor(state, spoken.speakerPersonaId))
                : source.type === "character.called" || source.type === "exchange.ended"
                  ? known.teller(full?.actorId)
                  : undefined;
            if (by) {
              const said = resident?.text ?? spoken?.text;
              const whispered = spoken?.kind === "whisper";
              if (resident) heard.add(source.eventId);
              return void written.push({
                sequence,
                entry: {
                  kind: "told",
                  ...noted,
                  by,
                  text:
                    said === undefined
                      ? frame.description
                      : `Told by ${by.name}${whispered ? " in a whisper" : ""}: ${quotation(said)}`,
                  ...(said !== undefined && { said }),
                  about: subjects(teller(by), ...others, here),
                  ...(whispered && { private: true }),
                },
                ...(resident?.sources && { given: resident.sources }),
              });
            }
            const doer = spoken?.speakerPersonaId ?? subject?.personId;
            written.push({
              sequence,
              entry: {
                kind: "perceived",
                ...(full?.hearingCause && { hearingCause: full.hearingCause }),
                ...(frame.modality === "sound" && { heard: true as const }),
                ...noted,
                text: spoken
                  ? `${known.player(spoken.speakerPersonaId).name} gestures: ${spoken.text}`
                  : frame.description,
                about: subjects(
                  doer === undefined ? undefined : (known.item(doer) ?? known.player(doer)),
                  ...others,
                  known.item(full?.actorId),
                  known.item(full?.targetId),
                  here,
                ),
                ...((category === DANGER ||
                  category === "turn" ||
                  category === DELIVERY ||
                  category === HOLDING_ALONE ||
                  category === ROUND_ALONE) && { private: true }),
              },
            });
          },
        },
      },
    );
    return { written, heard, rooms, gap: frames.some(({ type }) => type === "perception_gap") };
  };

  const start = since - 1n;
  // A page stops at arrival, but the player can remember earlier stays in this partition.
  const firstStay = stays.find(
    (visit) =>
      visit.spaceId === spaceId &&
      visit.worldMembershipId === worldMembershipId &&
      visit.personaId === personaId,
  );
  const evidenceStart = (firstStay?.from ?? since) - 1n;
  /** What an earlier stretch showed them, looked up once a page; nothing once `glances` is spent. */
  const glances: ReplayBudget = { left: REPLAYED };
  /** Whether something of this page was not found because an earlier stretch could not be replayed. */
  let missed = false;
  const glanced = new Map<string, Promise<Shown>>();
  const earlierRanges = (ranges: { from: bigint; through: bigint }[]) =>
    ranges.length && stored.packContentHash && !scope.timelineId.startsWith("branch:")
      ? stayHistory(
          client,
          authorization,
          scope,
          stored.packContentHash,
          ranges.map(({ from, through }) => ({
            partitionId: place.partitionId,
            after: from - 1n,
            through,
          })),
          glances.left,
          artifacts,
        )
      : undefined;
  const glance = (
    ranges: Awaited<ReturnType<typeof earlierRanges>>,
    from: bigint,
    through = from,
  ) => {
    const key = `${from}-${through}`;
    const found =
      glanced.get(key) ?? show(from - 1n, through, glances, ranges?.(place.partitionId, from - 1n));
    glanced.set(key, found);
    return found;
  };

  /** The sources of what was heard here whose every line they heard, here or before `after`. */
  const wholeSources = async ({ written, heard }: Shown, after: bigint) => {
    const elsewhere = written
      .flatMap(({ given = [] }) => given.flatMap(({ saidIn = [] }) => saidIn))
      .filter((id) => !heard.has(id));
    const all = new Set(heard);
    if (elsewhere.length > 0) {
      const sources = await eventPlaces(client, caller, place, elsewhere, evidenceStart);
      const ranges = await earlierRanges(
        [...sources.values()].filter((n) => n <= after).map((from) => ({ from, through: from })),
      );
      for (const [id, sequence] of sources)
        if (sequence <= after) {
          const { heard, gap } = await glance(ranges, sequence);
          if (heard.has(id)) all.add(id);
          missed ||= gap;
        }
    }
    return written.map((one): Written => {
      const { sequence, entry, given } = one;
      const whole = given?.filter(({ saidIn = [] }) => saidIn.every((id) => all.has(id)));
      if (entry.kind !== "told" || !whole?.length) return one;
      const sources = whole.map((source) => known.source(source));
      const [by, ...rest] = entry.about;
      const from = sources.map((source) => source.from);
      return { sequence, entry: { ...entry, sources, about: subjects(by, ...from, ...rest) } };
    });
  };

  /** The entries with a place they stood in, in the dark, by the name they saw it by before `after`. */
  const placesSeen = async (written: readonly Written[], after: bigint) => {
    const dark = (one: NotebookSubject) => one.kind === "place" && one.name === DARK;
    const names = new Map<string, string>();
    const ids = [
      ...new Set(written.flatMap(({ entry }) => entry.about.filter(dark).map((one) => one.id))),
    ];
    if (!ids.length) return written;
    const visits = await visitsToRooms(client, caller, place, ids, evidenceStart, after);
    const ranges = await earlierRanges(visits);
    for (const id of ids) {
      let gap = false;
      for (const { room, from, through } of visits) {
        if (room !== id) continue;
        // Mostly they saw it on coming in; otherwise it may have been lit while they stood there.
        const arrival = await glance(ranges, from);
        const visit = arrival.rooms.has(id) ? arrival : await glance(ranges, from, through);
        const name = visit.rooms.get(id);
        gap ||= visit.gap;
        if (name === undefined) continue;
        names.set(id, name);
        break;
      }
      missed ||= gap && !names.has(id);
    }
    if (names.size === 0) return written;
    const seen = (one: NotebookSubject) =>
      dark(one) ? { ...one, name: names.get(one.id) ?? one.name } : one;
    return written.map(
      (one): Written => ({ ...one, entry: { ...one.entry, about: one.entry.about.map(seen) } }),
    );
  };

  /** Every entry of the events after `after`, through `through` and before `before`, the oldest first. */
  const read = async (after: bigint, through: bigint, replay: ReplayBudget) => {
    known.begin();
    const shown = await show(after, through, replay, windows?.(place.partitionId, after));
    const own = replies.filter(
      ({ sequence }) =>
        sequence <= through && (sequence > after || (after === start && sequence === start)),
    );
    const counts = new Map<bigint, number>();
    const answers = own.flatMap((answer) =>
      answered(known, answer).map((entry): Written => {
        const { sequence } = answer;
        const nth = counts.get(sequence) ?? 0;
        counts.set(sequence, nth + 1);
        return { sequence, nth, entry };
      }),
    );
    const heard = await wholeSources(shown, after);
    const written = await placesSeen([...heard, ...answers], after);
    const seen = written.flatMap(({ entry }) => entry.about).find(({ id }) => id === asked);
    // A thing history cannot use the broader notebook's text search or secondhand reports.
    const concerns =
      thing !== undefined
        ? (entry: NotebookEntry, handledId?: string) =>
            entry.kind === "perceived" &&
            entry.about.some(
              (subject) =>
                (subject.kind === "thing" || subject.id === handledId) &&
                (handle ? subject.id === handle : subject.id === thing || subject.name === thing),
            )
        : asked === undefined
          ? () => true
          : known.concerns(asked, seen);
    return {
      gap: shown.gap,
      written: [...written]
        .sort((a, b) => (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0))
        .filter(
          ({ sequence, nth, entry, handledId }) =>
            (before?.answers === undefined ||
              sequence !== before.sequence - 1n ||
              nth === undefined ||
              nth < before.answers) &&
            concerns(entry, handledId),
        ),
    };
  };

  const replay: ReplayBudget = { left: REPLAYED };
  let through = before !== undefined && before.sequence <= head ? before.sequence - 1n : head;
  const spans = [];
  let lower = through;
  while (spans.length < WINDOWS && lower >= start) {
    const after = lower - start > WINDOW ? lower - WINDOW : start;
    spans.push({ partitionId: place.partitionId, after, through: lower });
    lower = after;
    if (after === start) break;
  }
  const replies = await visitorAnswers(client, caller, place, lower, through, lower === start);
  const windows =
    stored.packContentHash && !scope.timelineId.startsWith("branch:") && spans.length > 0
      ? await stayHistory(
          client,
          authorization,
          scope,
          stored.packContentHash,
          spans,
          replay.left,
          artifacts,
        )
      : undefined;
  let written: readonly Written[] = [];
  let partial = false;
  for (const { after } of spans) {
    if (written.length) break;
    const whole = replay.left === REPLAYED;
    const found = await read(after, through, replay);
    // What the steps before left is too little for this one: the next page begins with it.
    if (found.gap && !whole) break;
    partial ||= found.gap;
    written = found.written;
    through = after;
    if (after === start) break;
  }
  // One event's entries stay together, on the earlier page when they don't all fit on this one. Those of
  // an event with more than a page of them (declines all stand at the last event) are split.
  const cut = written.at(-ENTRIES - 1)?.sequence;
  let split: number | undefined;
  if (cut !== undefined) {
    const whole = written.filter(({ sequence }) => sequence > cut);
    if (whole.length > 0) written = whole;
    else {
      // Only a player's own acts tell so much at one event. What else it showed stays on the earlier page.
      written = written.slice(-ENTRIES).filter(({ nth }) => nth !== undefined);
      split = written[0]!.nth;
    }
    through = cut;
  }
  if (!damage && thing === undefined) await recordGuestVisit(client, authorization, original);
  const previous = stays[index - 1];
  const prefix = stays.length ? `${index}:` : "";
  const earlier =
    through > start || cut !== undefined
      ? `${prefix}${through + 1n}${split === undefined ? "" : `.${split}`}`
      : previous?.through !== undefined
        ? `${index - 1}:${previous.through + 1n}`
        : undefined;
  return {
    version: 1,
    ...account,
    entries: written.map(({ entry }) => entry),
    // Declines may stand where the notebook starts, with no event after it.
    ...(earlier && { earlier }),
    ...((partial || missed) && { partial: true }),
  };
}
