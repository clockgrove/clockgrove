import { visitorHandle } from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Step } from "./play-actions.js";
import type { Edge, Visit } from "./play-report.js";
import { type Position, person } from "./play-world.js";

type State = Position["document"]["state"];
export interface Way {
  past: string;
  name: string;
  by: "key" | "word" | "hand" | "force" | "tool" | "load" | "friend";
  with?: string;
  written: boolean;
  words: string;
}

export function latch(state: State, item: NonNullable<VisitorPolicy["fastenings"]>[number]) {
  const values = state.fastenings?.latches;
  return values && Object.hasOwn(values, item.id)
    ? values[item.id]
    : item.fastened
      ? "fastened"
      : "open";
}

// Describe effects only after the world accepted the act. Offers include unsuccessful attempts.
export function passed(policy: VisitorPolicy, position: Position, after: State, edge: Edge): Way[] {
  const { step, spaceId } = edge;
  const act = step.kind === "offer" ? step.act : step;
  const ways: Way[] = [];
  const before = position.document.state;
  const { personaId } = person(step.player, position);
  const thing = (id: string) =>
    policy.entities.find((e) => e.id === id || visitorHandle(policy, e) === id)?.name ?? id;
  const room = (id: string) => policy.spaces.find((s) => s.id === id)?.name ?? id;
  function add(past: string, name: string, by: Way["by"], how: string, using?: string) {
    const written = by !== "force";
    ways.push({
      past,
      name,
      by,
      ...(using && { with: using }),
      written,
      words: `${name} — ${how} (${written ? "written" : "general rules"}).`,
    });
  }
  for (const item of policy.fastenings ?? []) {
    if (latch(before, item) !== "fastened") continue;
    const now = latch(after, item);
    const on = item.on;
    const name =
      item.kind +
      " on " +
      ("entityId" in on ? thing(on.entityId) : on.exit + " from " + room(on.spaceId));
    if (now === "broken") {
      const tool = "toolId" in act && typeof act.toolId === "string" ? act.toolId : undefined;
      add(item.id, name, "force", tool ? "force with " + thing(tool) : "force by hand", tool);
    } else if (now === "open") {
      const key = [item.keyId, ...(item.alternateKeys ?? [])].find(
        (id) =>
          id &&
          before.entities.some(
            (e) =>
              e.objectId === id && e.heldBy?.kind === "persona" && e.heldBy.personaId === personaId,
          ),
      );
      if (act.kind === "say" || act.kind === "whisper")
        add(item.id, name, "word", "say the word “" + item.word + "”");
      else if (key) add(item.id, name, "key", "use the key " + thing(key), key);
      else add(item.id, name, "hand", "open by hand");
    }
  }
  if (
    step.kind === "move" &&
    spaceId &&
    after.visitors?.some((v) => v.personaId === personaId && v.spaceId !== spaceId)
  ) {
    const exit = policy.spaces
      .find((s) => s.id === spaceId)
      ?.exits.find((e) => e.name === step.exit);
    const past = spaceId + "/" + step.exit;
    const name = step.exit + " from " + room(spaceId);
    const way = exit?.way;
    if (way?.high || way?.steady)
      add(
        past,
        name,
        "friend",
        way.high ? "get a leg up from a friend" : "have a friend steady the way",
      );
    if (
      way?.emptyHanded ||
      way?.bears !== undefined ||
      way?.climb ||
      way?.width ||
      way?.gapMm !== undefined
    ) {
      const load = before.entities
        .filter((e) => e.heldBy?.kind === "persona" && e.heldBy.personaId === personaId)
        .map((e) => thing(e.objectId));
      add(past, name, "load", load.length ? "carry " + load.join(", ") : "go empty-handed");
    }
    if (exit?.requires) {
      const { entityId, state } = exit.requires;
      add(
        past,
        name,
        state === "held" ? "key" : "tool",
        thing(entityId) + " must be " + state,
        entityId,
      );
    }
  }
  if (
    step.kind === "offer" &&
    step.act.kind === "accept" &&
    step.act.help === "lift" &&
    typeof step.act.objectId === "string"
  )
    add(step.act.objectId, thing(step.act.objectId), "friend", "lift with a friend");
  if (
    act.kind === "use" &&
    "toolId" in act &&
    typeof act.toolId === "string" &&
    "targetId" in act &&
    typeof act.targetId === "string"
  )
    add(act.targetId, thing(act.targetId), "tool", "use " + thing(act.toolId), act.toolId);
  return ways;
}

interface Label {
  turns: number;
  ways: Map<string, Way>;
  previous?: Label;
  edge?: Edge;
}
function covers(a: Label, b: Label) {
  return a.turns <= b.turns && [...a.ways.keys()].every((k) => b.ways.has(k));
}
function keep(labels: Label[], label: Label) {
  if (labels.some((other) => covers(other, label))) return false;
  for (let i = labels.length - 1; i >= 0; i--) if (covers(label, labels[i]!)) labels.splice(i, 1);
  labels.push(label);
  return true;
}
function describe(labels: Label[]) {
  return labels
    .map((label) => {
      const walkthrough: Step[] = [];
      for (let p: Label | undefined = label; p?.edge; p = p.previous) walkthrough.push(p.edge.step);
      const ways = [...label.ways.values()];
      return {
        written: ways.every((w) => w.written),
        ways,
        turns: label.turns,
        walkthrough: walkthrough.reverse(),
        words: ways.map((w) => w.words).join(" ") || "No obstacle stands in the way.",
      };
    })
    .sort(
      (a, b) =>
        Number(b.written) - Number(a.written) || a.ways.length - b.ways.length || a.turns - b.turns,
    );
}

export function paths(
  visits: Visit[],
  outgoing: Edge[][],
  methods: Map<Edge, Way[]>,
  initialAwards: string[],
  limit: number,
) {
  const points = new Map<string, Label[]>();
  const endings = new Map<string, Label[]>();
  const wins: Label[] = [];
  function record(map: Map<string, Label[]>, id: string, label: Label) {
    const labels = map.get(id) ?? [];
    keep(labels, label);
    map.set(id, labels);
  }
  const root: Label = { turns: 0, ways: new Map() };
  const kept = visits.map<Label[]>(() => []);
  kept[0]!.push(root);
  const queue: [number, Label][] = [[0, root]];
  let complete = true;
  for (const id of initialAwards) record(points, id, root);
  function victory(at: number, label: Label) {
    const v = visits[at]!;
    if (v.won && v.ending !== undefined) {
      record(endings, v.ending, label);
      keep(wins, label);
    }
  }
  victory(0, root);
  // Award edges may converge on the same position. Record goals before discarding a covered arrival.
  search: for (const [from, previous] of queue) {
    if (!kept[from]!.includes(previous)) continue;
    for (const edge of outgoing[from]!) {
      const extra = methods.get(edge);
      const ways = extra?.length ? new Map(previous.ways) : previous.ways;
      for (const way of extra ?? []) ways.set(JSON.stringify([way.past, way.by, way.with]), way);
      const label = { turns: previous.turns + 1, ways, previous, edge };
      for (const id of edge.awards) record(points, id, label);
      victory(edge.to, label);
      if (!keep(kept[edge.to]!, label)) continue;
      if (queue.length >= limit) {
        complete = false;
        break search;
      }
      queue.push([edge.to, label]);
    }
  }
  return {
    complete,
    checked: queue.length,
    win: describe(wins),
    routes: (kind: string, id: string) =>
      describe((kind === "point" ? points : endings).get(id) ?? []),
  };
}

export function ordinaryWin(visits: Visit[], outgoing: Edge[][]) {
  const seen = new Map<number, Edge | undefined>([[0, undefined]]);
  for (const [at] of seen) {
    if (visits[at]!.won) {
      const steps: Step[] = [];
      for (let e = seen.get(at); e; e = seen.get(e.from)) steps.push(e.step);
      return steps.reverse();
    }
    for (const e of outgoing[at]!) {
      if ("result" in e.step && e.step.result && e.step.result !== "fair") continue;
      if (!seen.has(e.to)) seen.set(e.to, e);
    }
  }
  return null;
}
