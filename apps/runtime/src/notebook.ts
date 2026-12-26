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
  NO_SCENE_INTEREST,
  type NotebookEntry,
  type NotebookPage,
  type NotebookSource,
  type NotebookSubject,
  type NotebookTeller,
  type SceneSpaceDescription,
  type SpokenSource,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { isCharacter } from "@clockgrove/domain";
import {
  commonsVisitorMap,
  sensesOf,
  usesVisitorSenses,
  type VisitorMap,
  visitorItem,
  visitorsOf,
  withAmounts,
} from "@clockgrove/kernel";
import {
  type HydratedWorldOwner,
  type OwnAnswer,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  visitorAnswers,
  visitorBrought,
  visitorSince,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { quotation, readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { behaviorPolicyOf, visitorPolicyOf } from "./visitors.js";
import { publicVisitor, worldAuthorization } from "./world-commands.js";

/** Events one step of a page replays: as many as any catch-up may. */
const WINDOW = BigInt(FLASHBACK_BOUNDS.catchUpEvents);
/** Decision: a page goes back over this many windows for a first entry before it asks to be asked again. */
const WINDOWS = 5;
/** Decision: as many entries as a page may hold, so a storyteller can read one whole. */
const ENTRIES = 100;

export interface NotebookQuery {
  /** The id or name of a person, place or thing. */
  readonly about?: string;
  /** Only entries of events before this one: a page's `earlier`. */
  readonly before?: bigint;
}

interface Written {
  readonly sequence: bigint;
  readonly entry: NotebookEntry;
}

/** What a place is called to a player who can't see it. */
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
  readonly #items = new Map<string, NotebookSubject>();
  /** What a place was called when they came into it, which in the dark is not its name. */
  readonly #seen = new Map<string, string>();
  readonly place: (id: string) => NotebookSubject | undefined;

  constructor(
    private readonly policy: VisitorMap,
    { document: { state } }: HydratedWorldOwner,
    visitor: NonNullable<Parameters<typeof sensesOf>[1]>,
  ) {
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
    this.place = (id) => {
      if (!policy.spaces.some((one) => one.id === id)) return undefined;
      const { spaces } = commonsVisitorMap(
        policy,
        state.commons,
        visitor.personaId,
        state.simulationTime,
        id as Parameters<typeof commonsVisitorMap>[4],
      );
      const space = spaces.find((one) => one.id === id);
      const name = this.#seen.get(id) ?? (space?.dark ? DARK : space?.name);
      return name === undefined ? undefined : { kind: "place", id, name };
    };
  }

  cameInto({ spaceId, name }: SceneSpaceDescription): void {
    if (name !== DARK || !this.#seen.has(spaceId)) this.#seen.set(spaceId, name);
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
    const { id, name } = publicVisitor(personaId as Parameters<typeof publicVisitor>[0]);
    return { kind: "person", id, name };
  }

  /** Whoever a source's own words name as having told it. */
  source({ way, ...source }: SpokenSource): NotebookSource {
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
  concerns(asked: string): (entry: NotebookEntry) => boolean {
    const known = this.item(asked) ?? this.place(asked);
    const name = known?.name ?? asked;
    const same = (one: NotebookSubject) =>
      one.id === asked || (!known && one.name.toLowerCase() === asked.toLowerCase());
    // Every place is called this in the dark, so it names none of them.
    const named = known && name === DARK ? () => false : (text: string) => names(text, name);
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
    readonly answer?: { readonly characterId?: string; readonly reason?: string };
    readonly examined?: {
      readonly targetId: string;
      readonly name: string;
      readonly text: string;
    };
    readonly found?: readonly { readonly id: string; readonly name: string }[];
    readonly learned?: readonly string[];
    readonly sounds?: readonly string[];
    readonly visitorSpaceId?: string;
  };
  const here = visitorSpaceId === undefined ? undefined : known.place(visitorSpaceId);
  const perceived = (text: string, ...about: (NotebookSubject | undefined)[]): NotebookEntry => ({
    kind: "perceived",
    eventId,
    at: simulationTime.toString(),
    text,
    about: subjects(...about, here),
  });
  const entries: NotebookEntry[] = [];
  if (examined) {
    const { targetId: id, name, text } = examined;
    entries.push(perceived(`You look closely at ${name}. ${text}`, known.shown({ id, name })));
  }
  if (found?.length)
    entries.push(
      perceived(
        `You find: ${found.map(({ name }) => name).join(", ")}.`,
        ...found.map((one) => known.shown(one)),
      ),
    );
  if (sounds?.length) entries.push(perceived(`You listen. ${sounds.join(" ")}`));
  if (ruling) entries.push(perceived(ruling));
  // What a character taught is told by the lesson itself.
  if (learned?.length && !answer)
    entries.push(perceived(`You learn ${learned.map((id) => known.knowHow(id)).join(", ")}.`));
  if (answer?.reason) {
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
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  { about, before }: NotebookQuery,
): Promise<NotebookPage | typeof NO_NOTEBOOK> {
  const { personaId, worldMembershipId, principalId } = context;
  if (!personaId || !worldMembershipId)
    throw new AuthorizationRefusedError("only a visitor has a notebook");
  const authorization = worldAuthorization(context);
  const installed = await reader.installedResources(authorization, scope, "policies");
  const policies = installed.resources.map(({ content, path }) => decodeResource(content, path));
  const policy = visitorPolicyOf(policies);
  if (!policy?.notebook) return NO_NOTEBOOK;
  const stored = await reader.hydrate(authorization, scope);
  const head = stored.coveredHeadSequence;
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const caller = {
    ...authorization,
    callerKind: context.callerKind,
    authentication: context.authentication,
  };
  const since = await visitorSince(client, caller, place);
  if (since === undefined) return { version: 1, entries: [] };
  const { state } = stored.document;
  const known = new Known(
    withAmounts(
      withBrought(policy, await visitorBrought(client, caller, place, head)),
      behaviorPolicyOf(policies)?.amounts,
      state,
    ),
    stored,
    { principalId, worldMembershipId, personaId },
  );
  const concerns = about === undefined ? () => true : known.concerns(about);

  /** Every entry of the events after `after`, through `through`; undefined past what can be replayed. */
  const read = async (after: bigint, through: bigint): Promise<Written[] | undefined> => {
    const written: Written[] = [];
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
        stored,
        describe: false,
        cues: [],
        ...(artifacts && { artifacts }),
        notebook: {
          through,
          arrived(event: StoredEvent, room) {
            known.cameInto(room);
            const { name, description, entities, spaceId } = room;
            const seen = entities.map((one) => one.name).join(", ");
            written.push({
              sequence: event.partitionSequence,
              entry: {
                kind: "perceived",
                eventId: event.eventId,
                at: event.simulationTime.toString(),
                text: `You come into ${name}. ${description}${seen && ` You see: ${seen}.`}`,
                about: subjects(known.place(spaceId), ...entities.map((one) => known.shown(one))),
              },
            });
          },
        },
        guestEvidence: {
          joined() {},
          perceived(frame, sequence, source, _category, subject, resident) {
            const full = frame.detailLevel === "full" ? frame : undefined;
            const noted = {
              eventId: source.eventId,
              at: frame.simulationTime.toString(),
            };
            const push = (entry: NotebookEntry) => written.push({ sequence, entry });
            const here = known.place(frame.spaceId);
            const spoken = full?.speech;
            const by: NotebookTeller | undefined = resident
              ? { id: resident.id, name: resident.name, kind: "inhabitant" }
              : spoken && spoken.kind !== "emote"
                ? publicVisitor(spoken.speakerPersonaId)
                : source.type === "character.called" || source.type === "exchange.ended"
                  ? known.teller(full?.actorId)
                  : undefined;
            if (by) {
              const said = resident?.text ?? spoken?.text;
              const whispered = spoken?.kind === "whisper";
              const sources = resident?.sources?.map((one) => known.source(one));
              return void push({
                kind: "told",
                ...noted,
                by,
                text:
                  said === undefined
                    ? frame.description
                    : `Told by ${by.name}${whispered ? " in a whisper" : ""}: ${quotation(said)}`,
                ...(said !== undefined && { said }),
                ...(sources && { sources }),
                about: subjects(teller(by), ...(sources ?? []).map(({ from }) => from), here),
                ...(whispered && { private: true }),
              });
            }
            const doer = spoken?.speakerPersonaId ?? subject?.personId;
            push({
              kind: "perceived",
              ...noted,
              text: spoken
                ? `${known.player(spoken.speakerPersonaId).name} gestures: ${spoken.text}`
                : frame.description,
              about: subjects(
                doer === undefined ? undefined : known.player(doer),
                known.item(full?.actorId),
                known.item(full?.targetId),
                here,
              ),
            });
          },
        },
      },
    );
    if (frames.some(({ type }) => type === "perception_gap")) return undefined;
    for (const answer of await visitorAnswers(client, caller, place, after, through))
      for (const entry of answered(known, answer))
        written.push({ sequence: answer.sequence, entry });
    return written
      .filter(({ entry }) => concerns(entry))
      .sort((a, b) => (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0));
  };

  const start = since - 1n;
  let through = before !== undefined && before <= head ? before - 1n : head;
  let written: Written[] = [];
  for (let window = 0; window < WINDOWS && through > start && !written.length; window++) {
    const after = through - start > WINDOW ? through - WINDOW : start;
    const found = await read(after, through);
    if (!found) {
      through = start;
      break;
    }
    written = found;
    through = after;
  }
  // One event's entries stay together, on the earlier page when they don't all fit on this one.
  const cut = written.at(-ENTRIES - 1)?.sequence;
  if (cut !== undefined) {
    written = written.filter(({ sequence }) => sequence > cut);
    through = cut;
  }
  return {
    version: 1,
    entries: written.map(({ entry }) => entry),
    ...(through > start && { earlier: (through + 1n).toString() }),
  };
}
