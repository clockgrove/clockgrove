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
import { type NotebookChange } from "@clockgrove/contracts";
import {
  findEntity,
  type VisitorIdentity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  type CarryingMap,
  type DamageEffects,
  identifiableItem,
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
import { contactOf } from "./scene-friends.js";
import { perceivesVisitor } from "./scene-perceptions.js";

type Change = Extract<NotebookChange, { kind: "change" }>;
interface Step {
  event: StoredEvent;
  before: WorldState;
  state: WorldState;
  kernelEvent: WorldEvent | undefined;
}

function condition(state: WorldState, id: string, map: CarryingMap) {
  const entity = findEntity(state.entities, id);
  if (!entity) return;
  const heat = state.elements?.things[id];
  if (heat?.ash) return "ash";
  if (heat?.heat === "burning") return "burning";
  if (entity.damage?.fallen) return "fallen";
  if (entity.useCondition?.broken) return "broken";
  if (entity.damage?.step) return entity.damage.step;
  if (entity.useCondition?.mark) return "marked";
  return substance(map, entity)?.step ?? "whole";
}

/** The initiating event owns the changes. Subsequent anonymous sight/sound notices
 * are not additional blows. Never copy a whole effect (injuries, holdings or claims). */
function changes(
  { event, before, state, kernelEvent }: Step,
  map: CarryingMap,
  previous: Change | undefined,
): Change[] {
  if (
    !kernelEvent &&
    ![VISITOR_USE, VISITOR_MOBILITY, VISITOR_REFEREE, VISITOR_COMMONS].some(
      (type) => event.type === type,
    )
  )
    return [];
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
  };
  const visitor = event.type === VISITOR_USE || event.type === VISITOR_MOBILITY;
  const attempt =
    event.type === VISITOR_REFEREE ? (event.payload as VisitorRefereePayload) : undefined;
  const strike = attempt?.effect.transition;
  const contact = event.type === VISITOR_COMMONS ? contactOf(event.payload) : undefined;
  const structure = kernelEvent?.type === "structure.damaged" ? kernelEvent.payload : undefined;
  const actor =
    structure?.setter?.replace(/^persona:/u, "") ??
    (!kernelEvent && (payload.asked ?? event.attribution.personaId));
  const target =
    structure?.root ?? strike?.targetId ?? payload.action?.objectId ?? payload.targetId;
  const tool = attempt?.historyTool ?? payload.toolId;
  const act = structure?.loss ?? (attempt ? "try" : (payload.use ?? payload.action?.kind));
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
  const effects = encoded
    ? (decodeCanonicalNode(encoded) as DamageEffects)
    : (structure?.damage as DamageEffects | undefined);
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
    const { objectId: thing, how, from, to, pieces, made, by, on, spaceId, spilled } = change;
    // A pack strike (including a tried feat) settles its supports on the first notice.
    const start =
      payload.notice?.cascade && previous?.cause === change.cause ? previous : undefined;
    result.push({
      ...root,
      cause: change.cause,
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
  if (contact || kernelEvent?.type === "elements.changed") {
    const ids =
      contact?.kind === "hold"
        ? [contact.targetId]
        : contact?.kind === "pour" && contact.into
          ? [contact.into]
          : kernelEvent?.type === "elements.changed"
            ? kernelEvent.payload.changes.flatMap((c) =>
                c.kind === "burned" || c.kind === "caught" || c.kind === "put-out"
                  ? [c.objectId]
                  : [],
              )
            : [];
    for (const thing of new Set(ids)) {
      const old = before.elements?.things[thing],
        now = state.elements?.things[thing];
      if (
        !old ||
        !now ||
        old.heat === now.heat ||
        !(old.heat === "burning" || now.heat === "burning")
      )
        continue;
      const burn =
        kernelEvent?.type === "elements.changed"
          ? kernelEvent.payload.changes.find((c) => c.kind === "burned" && c.objectId === thing)
          : undefined;
      const by = contact
        ? event.attribution.personaId
        : ((burn?.kind === "burned" ? burn.setter : undefined) ?? now.by ?? old.by);
      const how = now.ash ? "burned" : now.heat === "burning" ? "caught" : "put-out";
      result.push({
        ...root,
        thing,
        how,
        act: contact?.kind ?? "fire",
        ...(burn?.kind === "burned" && burn.cause && { cause: burn.cause }),
        from: old.heat,
        to: now.ash ? "ash" : now.heat,
        ...(by && { by: by.replace(/^persona:/u, "") }),
        ...(contact && { tool: contact.objectId }),
      });
    }
  }
  return result;
}

/** Keep a private index during this read. Only the filtered side may be traversed
 * for a witness. In particular a guessed piece id cannot find its unseen parent. */
export class DamageHistory {
  private readonly rows: { full: Change; seen: Change | undefined; gap: boolean }[] = [];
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
      if (this.starter || this.claimed.has(id)) this.names.set(id, item.name);
      if (!view || !view.has(id)) return;
      this.names.set(id, item.name);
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
    const rows = changes(step, this.map, this.rows.at(-1)?.full);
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
    for (const full of rows) {
      const {
        thing: id,
        to,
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
        from,
      } = full;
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
      const material = used && (acted ? operand(used) : named(used));
      const shownTarget = target && (acted ? operand(target) : prior(target));
      const product = made && next(made),
        support = after && named(after),
        landing = on && named(on);
      const hidden =
        visitorFactRecord(this.map, id, "condition")?.secret ||
        ((act === "fire" || act === "hold" || act === "pour") &&
          visitorFactRecord(this.map, id, "heat")?.secret) ||
        findEntity(before.entities, id)?.damage?.piece?.secret.includes("condition");
      const seen: Change | undefined =
        !hidden && (acted || was || now)
          ? {
              kind: "change",
              thing: was || now || operand(id),
              how,
              to,
              ...((acted || was) && from && { from }),
              ...(direct &&
                !step.kernelEvent && {
                  ...(cause && { cause }),
                  ...(act && { act }),
                  ...(by && { by }),
                  ...(shownTarget && { target: shownTarget }),
                  ...(shownTool && { tool: shownTool }),
                }),
              ...(material && { used: material }),
              ...(product && { made: product }),
              ...(support && { after: support }),
              ...(landing && { on: landing }),
              ...(place && now && { place }),
              ...(parts?.length && { pieces: parts }),
              ...(loose?.length && { spilled: loose }),
            }
          : undefined;
      const row = { full, seen, gap: !!seen && this.missed.delete(id) };
      this.rows.push(row);
      if (seen) this.last.set(id, to);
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
      if (!handle || (handle !== thing && this.names.get(id) !== thing) || !observed(id)) continue;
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
  answer(thing?: string) {
    const wanted = new Set<string>();
    if (thing) {
      const item = visitorItemById(this.map, thing);
      if (
        this.starter ||
        this.claimed.has(thing) ||
        !item ||
        visitorHandle(this.map, item) === thing
      )
        wanted.add(thing);
      for (const [id, handle] of this.handles) if (handle === thing) wanted.add(id);
      for (const [id, name] of this.names) if (name === thing) wanted.add(id);
    }
    const subjects = new Set(wanted);
    const whole = new Set(this.claimed);
    const reversed: NotebookChange[] = [];
    let shows: string | undefined;
    // Trace links backwards, so a later repair of a support cannot explain an earlier fall.
    // Only material links carry title. A claim on a fallen part never confers the support.
    const followed = new Set<string>();
    for (let index = this.rows.length - 1; index >= 0; index--) {
      const { full, seen, gap } = this.rows[index]!;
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
        if (allowed && subjects.has(full.thing)) shows ??= change.to;
      }
      if (thing && !allowed && (gap || (!seen && followed.has(full.thing))))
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
