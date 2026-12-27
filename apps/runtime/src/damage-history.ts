import {
  decodeCanonicalNode,
  type StoredEvent,
  VISITOR_COMMONS,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_TRANSITION,
  VISITOR_USE,
  type VisitorRefereePayload,
} from "@clockgrove/application";
import { type NotebookChange } from "@clockgrove/contracts";
import { type VisitorIdentity, type WorldEvent, type WorldState } from "@clockgrove/domain";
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
  const entity = state.entities.find((e) => e.objectId === id);
  if (!entity) return;
  const heat = state.elements?.things[id];
  if (heat?.ash) return "ash";
  if (heat?.heat === "burning") return "burning";
  if (entity.damage?.fallen) return "fallen";
  if (entity.useCondition?.broken) return "broken";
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
    structure?.setter ?? (!kernelEvent && (payload.asked ?? event.attribution.personaId));
  const target = strike?.targetId ?? payload.targetId ?? payload.action?.objectId;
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
    const { objectId: thing, how, from, to, pieces, made, by, on, spaceId } = change;
    const { spilled } = change;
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
  if (contact?.kind === "hold" || kernelEvent?.type === "elements.changed") {
    const ids =
      contact?.kind === "hold"
        ? [contact.targetId]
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
      const by = now.by ?? old.by;
      const how = now.ash ? "burned" : now.heat === "burning" ? "caught" : "put-out";
      result.push({
        ...root,
        thing,
        how,
        act: "fire",
        from: old.heat,
        to: now.ash ? "ash" : now.heat,
        ...(by && { by: by.replace(/^persona:/u, "") }),
        ...(contact?.kind === "hold" && { tool: contact.objectId }),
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
  private readonly missed = new Set<string>();
  private readonly claimed = new Set<string>();
  constructor(
    private readonly map: CarryingMap,
    private readonly reader: VisitorIdentity,
    private readonly starter: boolean,
    head: WorldState,
    private readonly sight: boolean,
    private readonly perception: WorldPerceptionPolicy | undefined,
  ) {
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
    if (!rows.length && !arrival) return;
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
        (act === "fire" && visitorFactRecord(this.map, id, "heat")?.secret);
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
      const gap = !!seen && this.missed.delete(id);
      this.rows.push({ full, seen, gap });
      if (seen) this.last.set(id, to);
      else this.missed.add(id);
      for (const part of pieces ?? []) if (next(part)) this.last.set(part, "whole");
    }
    if (arrival && thing) {
      for (const entity of state.entities) {
        const id = entity.objectId;
        if (next(id) && (thing === id || this.names.get(id) === thing)) {
          if (
            visitorFactRecord(this.map, id, "condition")?.secret ||
            visitorFactRecord(this.map, id, "heat")?.secret
          )
            continue;
          const value = condition(state, id, this.map);
          if (value) this.last.set(id, value);
          if (this.missed.delete(id)) {
            const row = this.rows.findLast((r) => r.full.thing === id);
            if (row) row.gap = true;
          }
        }
      }
    }
  }
  answer(thing?: string) {
    const wanted = new Set<string>();
    if (thing) {
      if (this.starter || this.claimed.has(thing) || !visitorItemById(this.map, thing)?.discoverBy)
        wanted.add(thing);
      for (const [id, handle] of this.handles) if (handle === thing) wanted.add(id);
      for (const [id, name] of this.names) if (name === thing) wanted.add(id);
    }
    const subjects = new Set(wanted);
    const whole = new Set(this.claimed);
    const reversed: NotebookChange[] = [];
    let shows: string | undefined;
    for (const { full, seen, gap } of this.rows.toReversed()) {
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
      if (thing && change?.made && subjects.has(change.made)) shows ??= change.to;
      if (thing && change?.pieces?.some((part) => subjects.has(part))) shows ??= "whole";
      if (thing && !wanted.has(full.thing)) continue;
      if (change) {
        reversed.push(change);
        if (thing && change.after) wanted.add(change.after);
        if (allowed && subjects.has(full.thing)) shows ??= change.to;
      }
      if (thing && gap && !allowed) reversed.push({ kind: "missed" });
    }
    for (const id of subjects) shows ??= this.last.get(id);
    return { changes: reversed.reverse(), ...(shows && { shows }) };
  }
}
