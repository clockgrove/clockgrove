import {
  decodeCanonicalNode,
  decodeVisitorExamined,
  type StoredEvent,
  VISITOR_COMMONS,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_HOLDING,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_TRANSITION,
  VISITOR_USE,
  type VisitorRefereePayload,
} from "@clockgrove/application";
import { NOTEBOOK_ASPECTS, type NotebookChange } from "@clockgrove/contracts";
import {
  amountKind,
  countInWords,
  entitiesInside,
  findEntity,
  hasCharacter,
  type ThingElements,
  type VisitorIdentity,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  type CarryingMap,
  canCount,
  type DamageEffects,
  identifiableItem,
  issuedVisitorHandle,
  type RestoreEffect,
  sensesOf,
  substance,
  visitorDark,
  visitorFactRecord,
  visitorHandle,
  visitorInView,
  visitorItemById,
  visitorsOf,
  type WorldPerceptionPolicy,
  withAmounts,
} from "@clockgrove/kernel";
import { contactOf, doorChange } from "./scene-friends.js";
import { perceivesVisitor } from "./scene-perceptions.js";

type Change = Extract<NotebookChange, { kind: "change" }>;
interface Step {
  event: StoredEvent;
  before: WorldState;
  state: WorldState;
  kernelEvent: WorldEvent | undefined;
}
interface Told {
  readonly from: string | undefined;
  readonly to: string | undefined;
}
interface Recorded {
  readonly full: Change;
  /** What sight alone tells of it, when that is not all: no `to` tells nothing. */
  readonly sight?: Told;
  /** The condition it left, when `to` is not one. */
  readonly shows?: string | undefined;
}

const RESIDENT_ACTS: Partial<Record<WorldEvent["type"], string>> = {
  "resident.took": "take",
  "resident.dropped": "drop",
  "resident.stepped": "hit",
};
const AMOUNT_ACTS = {
  "amount.divided": "divide",
  "amount.joined": "join",
  "amount.made": "make",
  "resource.transferred": "pour",
};
/** The facts of which any one, being secret, hides everything the elements do to a thing. */
const MATERIAL_FACTS = ["material", "capacity", "amount", "holds", "heat", "wetness"];
const SEEN_READINGS = ["soaked", "frozen", "burning", "charred"];

function condition(state: Pick<WorldState, "elements" | "entities">, id: string, map: CarryingMap) {
  const entity = findEntity(state.entities, id);
  if (!entity) return;
  const heat = state.elements?.things[id];
  if (heat?.ash) return "ash";
  if (heat?.heat === "burning") return "burning";
  return physical(entity, map);
}

function physical(entity: WorldEntity, map: CarryingMap) {
  if (entity.damage?.fallen) return "fallen";
  if (entity.useCondition?.broken) return "broken";
  if (entity.damage?.step) return entity.damage.step;
  if (entity.useCondition?.mark) return "marked";
  return substance(map, entity)?.step ?? "whole";
}

/** What else is different of each thing after the event, but for what `known` has told already. */
function differences(
  { event, before, state, kernelEvent }: Step,
  map: CarryingMap,
  root: Omit<Change, "thing" | "how" | "to">,
  known: readonly Change[],
): Recorded[] {
  const rows: Recorded[] = [];
  const told = new Set<string>();
  const burnt = new Set<string>();
  for (const { thing, how, pieces = [], made, used } of known) {
    if (how === "caught" || how === "put-out" || how === "burned") burnt.add(thing);
    else for (const id of [thing, ...pieces, made, used]) if (id) told.add(id);
  }
  const add = (thing: string, how: string, from: string, to: string, extra?: Partial<Told>) => {
    if (from === to) return;
    const { tool, ...rest } = root;
    const full = { ...rest, ...(tool && tool !== thing && { tool }), thing, how, from, to };
    rows.push({ full, ...(extra && { sight: { from, to, ...extra } }) });
  };
  const count = (resource: WorldEntity["resource"], near = true) => {
    if (!resource?.quantity) return "none";
    const kind = amountKind(map, resource.kind);
    const { quantity } = resource;
    const unit = kind ? (quantity === 1 ? kind.one : kind.many) : resource.kind;
    return `${near ? quantity : countInWords(quantity)} ${unit}`;
  };
  const contents = (thing: WorldEntity, from?: WorldEntity, to?: WorldEntity) => {
    const kind = amountKind(map, thing.resource?.kind);
    const seen = kind && canCount(map, thing, true);
    const [was, now] = [count(from?.resource, false), count(to?.resource, false)];
    add(
      thing.objectId,
      "contents",
      count(from?.resource),
      count(to?.resource),
      seen && was !== now ? { from: was, to: now } : { from: undefined, to: undefined },
    );
  };
  if (before.entities !== state.entities) {
    // Things also come and go by travel. Only an act on amounts makes them or uses them up.
    const amounts = kernelEvent
      ? /^(?:amount|resource)\./u.test(kernelEvent.type)
      : event.type === VISITOR_COMMONS || event.type === VISITOR_USE;
    for (const now of state.entities) {
      const { objectId: id } = now;
      const old = findEntity(before.entities, id);
      if (old === now || told.has(id) || hasCharacter(now) || state.elements?.things[id]?.ash)
        continue;
      if (!old) {
        if (amounts && now.made) contents(now, undefined, now);
        continue;
      }
      const [had, has] = [old.useCondition, now.useCondition];
      if (old.resource?.quantity !== now.resource?.quantity) contents(now, old, now);
      if (!had?.consumed && has?.consumed) add(id, "used-up", "whole", "used up");
      if (!!had?.opened !== !!has?.opened)
        add(id, "fastening", had?.opened ? "open" : "closed", has?.opened ? "open" : "closed");
      if (old.burning !== now.burning) {
        const spent = !now.burning && now.resource?.quantity === 0;
        const act = spent ? "out of fuel" : now.burning ? "light" : "extinguish";
        rows.push({
          full: {
            ...root,
            ...((spent || !root.act) && { act }),
            thing: id,
            how: "light",
            from: old.burning ? "lit" : "out",
            to: now.burning ? "lit" : "out",
          },
        });
      }
      if (had !== has || old.damage !== now.damage)
        add(id, root.act ?? "use", physical(old, map), physical(now, map));
    }
    if (amounts)
      for (const old of before.entities)
        if (old.made && !told.has(old.objectId) && !findEntity(state.entities, old.objectId))
          contents(old, old);
  }
  const [readings, next] = [before.elements?.things, state.elements?.things];
  if (readings && next && readings !== next)
    for (const [id, now] of Object.entries(next)) {
      const old = readings[id];
      if (!old || old === now || told.has(id)) continue;
      const seen = (value: string) => (SEEN_READINGS.includes(value) ? value : undefined);
      const holds = ({ holds, amount }: ThingElements) => (holds ? `${amount} ${holds}` : "none");
      const felt = (from: string, to: string) => ({ from: seen(from), to: seen(to) });
      add(id, "wetness", old.wetness, now.wetness, felt(old.wetness, now.wetness));
      if (!burnt.has(id)) add(id, "heat", old.heat, now.heat, felt(old.heat, now.heat));
      add(id, "contents", holds(old), holds(now));
    }
  if (before.fastenings !== state.fastenings) {
    const [had, has] = [before.fastenings, state.fastenings];
    for (const { id, on, fastened } of map.fastenings ?? []) {
      if (!("entityId" in on) || told.has(on.entityId)) continue;
      const first = fastened ? "fastened" : "open";
      add(on.entityId, "fastening", had?.latches[id] ?? first, has?.latches[id] ?? first);
    }
    const barred = (id: string, facts: typeof had) =>
      facts?.bars?.some(({ targetId }) => targetId === id) ? "barred" : "unbarred";
    for (const id of new Set([...(had?.bars ?? []), ...(has?.bars ?? [])].map((b) => b.targetId)))
      if (!told.has(id)) add(id, "fastening", barred(id, had), barred(id, has));
  }
  return rows;
}

/** The initiating event owns the changes. Subsequent anonymous sight/sound notices
 * are not additional blows. Never copy a whole effect (injuries, holdings or claims). */
function changes(
  step: Step,
  map: CarryingMap,
  previous: (cause: string) => Change | undefined,
): Recorded[] {
  const { event, before, state, kernelEvent } = step;
  const result: Change[] = [];
  const payload = event.payload as {
    damage?: readonly unknown[];
    notice?: { cascade?: readonly unknown[] };
    restoration?: readonly unknown[];
    action?: { kind: string; objectId: string };
    use?: string;
    toolId?: string;
    targetId?: string;
    asked?: string;
    condition?: { broken?: boolean; mark?: number };
    fact?: { action?: string; changes?: readonly { type: keyof typeof AMOUNT_ACTS }[] };
  };
  const visitor = event.type === VISITOR_USE || event.type === VISITOR_MOBILITY;
  const attempt =
    event.type === VISITOR_REFEREE ? (event.payload as VisitorRefereePayload) : undefined;
  const strike = attempt?.effect.transition;
  const contact = event.type === VISITOR_COMMONS ? contactOf(event.payload) : undefined;
  const structure = kernelEvent?.type === "structure.damaged" ? kernelEvent.payload : undefined;
  const resident =
    kernelEvent?.type === "resident.took" ||
    kernelEvent?.type === "resident.dropped" ||
    kernelEvent?.type === "resident.stepped"
      ? kernelEvent.payload
      : undefined;
  const physicalDamage = (resident ?? structure)?.damage as DamageEffects | undefined;
  const inner = kernelEvent?.payload as { actorId?: string; change?: unknown } | undefined;
  const actor =
    inner?.actorId ??
    structure?.setter?.replace(/^persona:/u, "") ??
    (!kernelEvent && (payload.asked ?? event.attribution.personaId));
  const target =
    (resident && "objectId" in resident ? resident.objectId : undefined) ??
    structure?.root ??
    strike?.targetId ??
    payload.action?.objectId ??
    payload.targetId;
  // What a resident strikes with wears by it.
  const tool =
    attempt?.historyTool ??
    payload.toolId ??
    contact?.objectId ??
    physicalDamage?.changes.find((change) => resident && change.how === "wear")?.objectId;
  const { type } = kernelEvent ?? event;
  const change = payload.fact?.changes?.[0]?.type;
  const act = kernelEvent
    ? (RESIDENT_ACTS[kernelEvent.type] ??
      structure?.loss ??
      (type === "elements.changed"
        ? "exposure"
        : typeof inner?.change === "string"
          ? inner.change
          : type.split(".").at(-1)))
    : attempt
      ? "try"
      : (payload.use ??
        payload.action?.kind ??
        contact?.kind ??
        doorChange(event) ??
        (change ? AMOUNT_ACTS[change] : payload.fact?.action));
  const root = {
    kind: "change" as const,
    cause: structure?.cause ?? event.eventId,
    ...(actor && { by: actor }),
    ...(act && { act }),
    ...(target && { target }),
    ...(tool && { tool }),
  };
  if (visitor && payload.restoration) {
    const restored = decodeCanonicalNode(payload.restoration) as RestoreEffect;
    const thing = restored.thing.objectId;
    result.push({
      ...root,
      thing,
      how: "restore",
      act: "restore",
      from: restored.from,
      to: restored.from === "fallen" ? "standing" : (condition(state, thing, map) ?? "whole"),
    });
  }
  const encoded = visitor && (payload.damage ?? payload.notice?.cascade);
  const effects = encoded ? (decodeCanonicalNode(encoded) as DamageEffects) : physicalDamage;
  const impact = strike?.condition ?? (visitor && payload.condition);
  if (target && impact && (impact.mark || impact.broken) && !payload.damage) {
    const from = condition(before, target, map);
    const to = impact.broken ? "broken" : "marked";
    if (
      from &&
      (from !== to ||
        impact.mark !== before.entities.find((e) => e.objectId === target)?.useCondition?.mark)
    )
      result.push({ ...root, thing: target, how: attempt ? "try" : (act ?? "use"), from, to });
  }
  for (const change of effects?.changes ?? []) {
    const { objectId: thing, how, from, to, pieces, by, on, spaceId, spilled } = change;
    const cause = change.cause ?? root.cause;
    // A pack strike (including a tried feat) settles its supports on the first notice.
    const start = payload.notice?.cascade ? previous(cause) : undefined;
    // One unit that broke straight out of its group has a history of its own.
    const lost = effects?.losses?.find((loss) => pieces?.length && loss.pieces[0] === pieces[0]);
    const unit = lost && lost.thing.objectId !== thing ? lost.thing.objectId : undefined;
    const made = change.made ?? unit;
    result.push({
      ...root,
      cause,
      ...(start?.act && { act: start.act }),
      ...(start?.by && { by: start.by }),
      ...(start?.target && { target: start.target }),
      ...(start?.tool && { tool: start.tool }),
      thing,
      how,
      from,
      to,
      ...(pieces?.length && { pieces }),
      ...(made && { made }),
      ...(spilled?.length && { spilled }),
      ...(how === "mend" && by && { used: by }),
      ...(how === "blow" && by && !tool && { tool: by }),
      ...(by &&
        (how === "collapse" ||
          how === "load" ||
          (how === "blow" && by !== tool && result.some((c) => c.thing === by))) && { after: by }),
      ...(on && { on }),
      ...(how === "collapse" && { place: spaceId }),
    });
  }
  const [readings, next] = [before.elements?.things, state.elements?.things];
  if (readings && next && readings !== next)
    for (const [thing, now] of Object.entries(next)) {
      const old = readings[thing];
      if (
        !old ||
        old.heat === now.heat ||
        !(old.heat === "burning" || now.heat === "burning") ||
        result.some((row) => row.thing === thing)
      )
        continue;
      const burn =
        kernelEvent?.type === "elements.changed"
          ? kernelEvent.payload.changes.find((c) => c.kind === "burned" && c.objectId === thing)
          : undefined;
      const burned = burn?.kind === "burned" ? burn : undefined;
      const by = kernelEvent ? (burned?.setter ?? now.by ?? old.by) : root.by;
      const how = now.ash ? "burned" : now.heat === "burning" ? "caught" : "put-out";
      const spilled = now.ash ? [...entitiesInside(before.entities, thing)] : [];
      const { by: _, ...rest } = root;
      result.push({
        ...rest,
        thing,
        how,
        ...(kernelEvent && { act: "fire" }),
        ...(burned?.cause && { cause: burned.cause }),
        from: old.heat,
        to: now.ash ? "ash" : now.heat,
        ...(by && { by: by.replace(/^persona:/u, "") }),
        ...(spilled.length && { spilled }),
        ...(burned?.ashGrams && { left: `${burned.ashGrams} g of ash` }),
      });
    }
  return [
    ...result.map((full) => ({
      full,
      ...(full.how === "put-out" && { shows: condition(state, full.thing, map) }),
    })),
    ...differences(step, map, root, result),
  ];
}

/** Keep a private index during this read. Only the filtered side may be traversed
 * for a witness. In particular a guessed piece id cannot find its unseen parent. */
export class DamageHistory {
  private readonly rows: {
    full: Change;
    seen: Change | undefined;
    gap: boolean;
    aspect: boolean;
    shows: string | undefined;
  }[] = [];
  /** The handle a look gives each thing they know while its own names something else too. */
  private readonly issued = new Map<string, string>();
  private readonly handles = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private readonly last = new Map<string, string>();
  private readonly missed = new Map<string, { gap: boolean }>();
  private readonly claimed = new Set<string>();
  constructor(
    private readonly map: CarryingMap,
    private readonly reader: VisitorIdentity,
    private readonly starter: boolean,
    head: WorldState,
    private readonly sight: boolean,
    private readonly perception: WorldPerceptionPolicy | undefined,
    private readonly firsthand = false,
    /** The one thing the reader's present look calls by what they ask for. */
    private readonly chosen?: string,
  ) {
    // Title grants access to records, never the right to paint an unwitnessed act.
    if (firsthand) return;
    for (const entity of head.entities) {
      const owner = entity.ownership?.owner;
      if (owner?.kind === "persona" && owner.personaId === reader.personaId)
        this.claimed.add(entity.objectId);
    }
    for (const loss of head.breaks ?? []) {
      const owner = loss.thing.ownership?.owner;
      if (
        owner?.kind === "persona" &&
        owner.personaId === reader.personaId &&
        (!loss.claim || loss.claim.deadline > head.simulationTime)
      )
        this.claimed.add(loss.source);
    }
  }
  private view(state: WorldState, event: StoredEvent) {
    const people = visitorsOf(state);
    const body = people.body(this.reader);
    const spaceId = !body?.steppedOut && body?.spaceId;
    const map = withAmounts(this.map, this.map.amounts, state);
    const observer = { personaId: this.reader.personaId, senses: sensesOf(people, this.reader) };
    const lit =
      this.sight &&
      spaceId &&
      !visitorDark(map, spaceId, state, observer.senses) &&
      (!this.perception ||
        perceivesVisitor(
          state,
          this.perception,
          { observerId: "scene:" + this.reader.personaId, spaceId, ceiling: "full" },
          event.eventId,
          "sight",
        ));
    const view =
      lit && visitorInView(map, { state, possessions: people.held() }, observer, spaceId);
    return (id: string) => {
      const item = identifiableItem(map, observer, id, true);
      if (!item) return;
      const near = view && view.has(id);
      if (near || this.starter || this.claimed.has(id)) {
        this.names.set(id, item.name);
        this.issued.set(id, issuedVisitorHandle(map, item.item));
      }
      if (!near) return;
      this.handles.set(id, item.id);
      return item.id;
    };
  }
  visit(step: Step, thing: string | undefined) {
    const { event, before, state } = step;
    const own =
      event.principalId === this.reader.principalId &&
      event.attribution.personaId === this.reader.personaId &&
      event.attribution.worldMembershipId === this.reader.worldMembershipId;
    const rows = changes(
      step,
      withAmounts(this.map, this.map.amounts, state),
      (cause) => this.rows.findLast(({ full }) => full.cause === cause)?.full,
    );
    const arrival = own && event.type === VISITOR_TRANSITION;
    const examined =
      own && event.type === VISITOR_EXAMINED ? decodeVisitorExamined(event).objectId : undefined;
    // Light can be kindled, carried in, uncovered or spread by fire.
    const visibility =
      thing &&
      (arrival ||
        examined ||
        step.kernelEvent?.type === "elements.changed" ||
        [
          VISITOR_TRANSITION,
          VISITOR_SENSE,
          VISITOR_HOLDING,
          VISITOR_MOBILITY,
          VISITOR_FASTENING,
          VISITOR_USE,
          VISITOR_COMMONS,
        ].some((type) => type === event.type));
    if (!rows.length && !visibility) return;
    const prior = this.view(before, event),
      next = this.view(state, event);
    const resident = step.kernelEvent && RESIDENT_ACTS[step.kernelEvent.type];
    for (const { full, sight, shows } of rows) {
      const aspect = NOTEBOOK_ASPECTS.includes(full.how);
      const {
        thing: id,
        after,
        on,
        used,
        made,
        pieces,
        spilled,
        tool,
        target,
        how,
        by,
        act,
        cause,
        place,
      } = full;
      const holder = (findEntity(state.entities, id) ?? findEntity(before.entities, id))?.heldBy;
      const held = holder?.kind === "persona" && holder.personaId === this.reader.personaId;
      const { from, to } = sight && !held ? sight : full;
      const was = prior(id),
        now = next(id);
      const named = (item: string) => prior(item) ?? next(item);
      const acted = own && !step.kernelEvent;
      const operand = (raw: string) => {
        const item = visitorItemById(this.map, raw);
        return item ? visitorHandle(this.map, item) : raw;
      };
      const direct = acted || (was && (!target || prior(target)));
      const list = (items: readonly string[] | undefined) =>
        items?.flatMap((item) => next(item) ?? []);
      const parts = list(pieces),
        loose = list(spilled);
      const shownTool = tool && (acted ? operand(tool) : named(tool));
      const matter = used && (acted ? operand(used) : named(used));
      const shownTarget = target && (acted ? operand(target) : prior(target));
      const actor = by && resident ? named(by) : by;
      const product =
          made &&
          (next(made) ??
            // A unit that broke as it left its group was never there to be seen whole.
            (was && parts?.length && !findEntity(state.entities, made) ? made : undefined)),
        support = after && named(after),
        landing = on && named(on);
      const secret = (fact: string) => visitorFactRecord(this.map, id, fact)?.secret;
      const material = how === "wetness" || how === "heat" || how === "contents";
      const hidden =
        (material ? MATERIAL_FACTS.some(secret) : secret("condition")) ||
        ((how === "caught" || how === "put-out" || how === "burned") && secret("heat")) ||
        findEntity(before.entities, id)?.damage?.piece?.secret.includes("condition");
      const seen: Change | undefined =
        !hidden && to && ((acted && (!sight || held)) || was || now)
          ? {
              kind: "change",
              thing: was || now || operand(id),
              how,
              to,
              ...((acted || was) && from && { from }),
              ...(direct &&
                (resident ? actor : !step.kernelEvent) && {
                  ...(cause && { cause }),
                  ...(act && { act }),
                  ...(actor && { by: actor }),
                  ...(shownTarget && { target: shownTarget }),
                  ...(shownTool && { tool: shownTool }),
                }),
              ...(matter && { used: matter }),
              ...(product && { made: product }),
              ...(support && { after: support }),
              ...(landing && { on: landing }),
              ...(place && now && { place }),
              ...(parts?.length && { pieces: parts }),
              ...(loose?.length && { spilled: loose }),
            }
          : undefined;
      const row = {
        full,
        seen,
        gap: !aspect && !!seen && this.missed.delete(id),
        aspect,
        shows: aspect ? undefined : (shows ?? full.to),
      };
      this.rows.push(row);
      // Nobody is told they missed what they can neither see now nor need for a cause.
      if (aspect) continue;
      if (seen) this.last.set(id, row.shows!);
      else if (!hidden) this.missed.set(id, row);
      for (const part of pieces ?? []) if (next(part)) this.last.set(part, "whole");
    }
    if (thing && visibility)
      this.observe(state, thing, next, (id) => arrival || examined === id || !prior(id));
  }
  private observe(
    state: WorldState,
    thing: string,
    next: ReturnType<DamageHistory["view"]>,
    observed: (id: string) => boolean,
  ) {
    for (const entity of state.entities) {
      const id = entity.objectId;
      const handle = next(id);
      const asked =
        id === this.chosen ||
        [handle, this.names.get(id), this.issued.get(id)].some((word) => word === thing);
      if (!handle || !asked || !observed(id)) continue;
      if (
        visitorFactRecord(this.map, id, "condition")?.secret ||
        visitorFactRecord(this.map, id, "heat")?.secret ||
        entity.damage?.piece?.secret.includes("condition")
      )
        continue;
      const value = condition(state, id, this.map);
      if (value) this.last.set(id, value);
      // Renewed sight can reveal a gap even when the player sees no further act.
      const missed = this.missed.get(id);
      if (missed) {
        missed.gap = true;
        this.missed.delete(id);
      }
    }
  }
  /** The things a word names: one by its exact ID or issued handle, else all of that name. */
  private meant(thing: string): { ids: readonly string[]; exact: boolean } {
    if (this.chosen) return { ids: [this.chosen], exact: true };
    const called = (words: ReadonlyMap<string, string>) =>
      [...words].flatMap(([id, word]) => (word === thing ? [id] : []));
    const item = visitorItemById(this.map, thing);
    const readable = this.starter || this.claimed.has(thing);
    const seen = called(this.handles);
    if (seen.length) return { ids: seen, exact: true };
    if (readable && (item || this.names.has(thing))) return { ids: [thing], exact: true };
    const issued = called(this.issued);
    if (issued.length) return { ids: issued, exact: true };
    const named = called(this.names);
    if (named.length) return { ids: named, exact: false };
    const open = readable || !item || visitorHandle(this.map, item) === thing;
    return { ids: open ? [thing] : [], exact: false };
  }
  /** What the notebook's entries call the one thing meant; none when only a name is asked for. */
  handleOf(thing: string) {
    const { ids, exact } = this.meant(thing);
    return exact ? (this.handles.get(ids[0]!) ?? ids[0]) : undefined;
  }
  answer(thing?: string) {
    const wanted = new Set(thing ? this.meant(thing).ids : []);
    const subjects = new Set(wanted);
    const whole = new Set(this.claimed);
    const reversed: NotebookChange[] = [];
    let shows: string | undefined;
    // Trace links backwards, so a later repair of a support cannot explain an earlier fall.
    // Only material links carry title. A claim on a fallen part never confers the support.
    const followed = new Set<string>();
    for (let index = this.rows.length - 1; index >= 0; index--) {
      const { full, seen, gap, aspect, shows: left } = this.rows[index]!;
      // How wet or full a support was explains no fall.
      if (aspect && thing && !subjects.has(full.thing)) continue;
      const products = [...(full.pieces ?? []), ...(full.made ? [full.made] : [])];
      if (products.some((id) => whole.has(id))) whole.add(full.thing);
      const allowed = this.starter || whole.has(full.thing);
      const change = allowed ? full : seen;
      if (
        change &&
        thing &&
        (change.pieces?.some((id) => wanted.has(id)) || (change.made && wanted.has(change.made)))
      )
        wanted.add(full.thing);
      const born = thing && products.some((part) => subjects.has(part));
      if (born && !change && products.some((part) => subjects.has(part) && this.last.has(part))) {
        reversed.push({ kind: "missed" });
      }
      if (thing && change?.made && subjects.has(change.made)) shows ??= change.to;
      if (thing && change?.pieces?.some((part) => subjects.has(part))) shows ??= "whole";
      if (thing && !wanted.has(full.thing)) continue;
      if (change) {
        reversed.push(change);
        if (thing && change.after) {
          const support = full.after!;
          wanted.add(support);
          followed.add(support);
        }
        if (thing && change.how === "collapse" && !change.after && full.after)
          reversed.push({ kind: "missed" });
        if (allowed && subjects.has(full.thing)) shows ??= left;
      }
      if (thing && !allowed && !aspect && (gap || (!seen && followed.has(full.thing))))
        reversed.push({ kind: "missed" });
    }
    for (const id of subjects)
      if (!this.starter && !this.claimed.has(id) && this.last.has(id)) shows = this.last.get(id);
    for (const id of subjects) shows ??= this.last.get(id);
    const changes = reversed
      .reverse()
      .filter((row, index, all) => row.kind !== "missed" || all[index - 1]?.kind !== "missed");
    if (this.firsthand) {
      // Resolve labels only after tracing the links by handle. These names came
      // from the reader's own view, including for things no longer in sight.
      const labels = new Map(
        Array.from(this.handles, ([id, handle]) => [handle, this.names.get(id)]),
      );
      const name = (handle: string) => labels.get(handle) ?? handle;
      return {
        changes: changes.map((step) =>
          step.kind === "missed"
            ? step
            : {
                ...step,
                thing: name(step.thing),
                ...(step.after && { after: name(step.after) }),
                ...(step.tool && { tool: name(step.tool) }),
                ...(step.used && { used: name(step.used) }),
              },
        ),
      };
    }
    return { changes, ...(shows && { shows }) };
  }
}
