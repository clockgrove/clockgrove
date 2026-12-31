import { type PrivateGameAnswer } from "@clockgrove/client";
import {
  CLOSE_UP_SHARE,
  type PaintingScene,
  type PictureArt,
  paintingFit,
  paintingScene,
} from "@clockgrove/contracts";

type Point = readonly [number, number];

export interface PaintingLayout {
  readonly size: Point;
  readonly token: Point;
  readonly kind: string;
  readonly cell?: number | undefined;
  readonly style: string;
  readonly keys: readonly string[];
  readonly slots: { you: Point; things: readonly Point[]; people: readonly Point[] };
  readonly places: Readonly<Record<string, { sign: string; at?: Point | undefined }>>;
}

/** Only references to subjects, never prose, can centre a picture. */
export function actSubjects(act: object): string[] {
  return Object.entries(act).flatMap(([key, value]) =>
    typeof value === "string" &&
    [
      "objectId",
      "characterId",
      "personId",
      "targetId",
      "containerId",
      "toolId",
      "keyId",
      "fromObjectId",
      "into",
      "target",
    ].includes(key)
      ? [value]
      : [],
  );
}

/** Select on public handles, then let paintingScene group, anonymise and order the result as usual. */
export function paintingSubject(
  answer: PrivateGameAnswer,
  art: PictureArt & { paintingLayout?: PaintingLayout },
  focus: readonly string[] = [],
):
  | {
      scene: PaintingScene;
      part?: PrivateGameAnswer;
      closeUp?: Pick<PictureArt, "frame" | "spots">;
    }
  | undefined {
  const { look } = answer;
  const whole = paintingScene(answer, art);
  if (!look.ok || !whole) return;
  const layout = art.paintingLayout;
  const limits = layout && {
    style: layout.style,
    pieces: new Set(layout.keys),
    places: new Map(Object.entries(layout.places)),
  };
  const fits = (scene: PaintingScene) => {
    try {
      return paintingFit.fitsPainting(scene, limits, paintingFit.factsOf(scene));
    } catch {
      return false;
    }
  };
  if (fits(whole)) return { scene: whole };
  const people = answer.people.filter((p) => p.id !== answer.guestId && p.id !== look.selfId);
  const containers = new Map(look.entities.map((item) => [item.id, item.container?.id]));
  const anchors = [
    ...focus,
    ...(answer.performed ? [answer.performed.target] : []),
    ...answer.inventory.map((item) => item.id),
  ];

  type Way = (typeof look.exits)[number];
  type Candidate = { id: string; distance: number; way?: Way | undefined };
  const ids = [...containers.keys(), ...people.map((p) => p.id)];
  const framed = (layout: PaintingLayout) => {
    const { slots, size, cell } = layout;
    const pointOf = (at?: Point): Point =>
      layout.kind === "card" || !at
        ? [size[0] >> 1, size[1] >> 1]
        : cell
          ? [at[0] * cell + (cell >> 1), at[1] * cell + (cell >> 1)]
          : at;
    const origin = pointOf(layout.places[whole.place]?.at);
    const positions = new Map<string, Point>();
    const spot = (id: string) =>
      art.spots && Object.hasOwn(art.spots, id) ? art.spots[id] : undefined;
    for (const item of look.entities) {
      const fixed = spot(item.id);
      if (fixed) positions.set(item.id, fixed);
    }
    const fixed = [...positions.values()];
    const free = slots.things.filter(
      ([x, y]) =>
        !fixed.some(
          ([a, b]) => Math.abs(x - a) < layout.token[0] && Math.abs(y - b) < layout.token[1],
        ),
    );
    let next = 0;
    for (const item of look.entities) {
      if (positions.has(item.id) || item.container) continue;
      const point = free[next++];
      if (point) positions.set(item.id, point);
    }
    people.forEach(({ id }, i) => {
      const point = spot(id) ?? slots.people[i];
      if (point) positions.set(id, point);
    });
    // Match draw.ts: all descendants stack above the same fixed or slotted base.
    // Freeze their centres before selection so removing a sibling cannot shift the rest.
    const roots = new Map<string, string | undefined>();
    for (const id of positions.keys()) roots.set(id, id);
    const heights = new Map<string, number>();
    for (const { id, container } of look.entities) {
      if (!container || positions.has(id)) continue;
      const path = new Set<string>();
      let current: string | undefined = id;
      while (current !== undefined && !roots.has(current) && !path.has(current)) {
        path.add(current);
        current = containers.get(current);
      }
      const root = current === undefined ? undefined : roots.get(current);
      for (const member of path) roots.set(member, root);
      if (root === undefined) continue;
      const [x, y] = positions.get(root)!;
      const height = (heights.get(root) ?? 0) + 1;
      heights.set(root, height);
      positions.set(id, [x, y - (layout.token[1] >> 1) * height]);
    }
    const anchor = anchors.find((id) => positions.has(id));
    const centre = (anchor && positions.get(anchor)) || slots.you;
    const start = (i: 0 | 1) =>
      Math.max(
        0,
        Math.min(
          Math.round(size[i] * (1 - CLOSE_UP_SHARE)),
          Math.round(origin[i] + centre[i] - (size[i] * CLOSE_UP_SHARE) / 2),
        ),
      );
    const frame: Point = [start(0), start(1)];
    const inside = ([x, y]: Point) =>
      x + origin[0] >= frame[0] &&
      x + origin[0] < frame[0] + size[0] * CLOSE_UP_SHARE &&
      y + origin[1] >= frame[1] &&
      y + origin[1] < frame[1] + size[1] * CLOSE_UP_SHARE;

    const candidates: Candidate[] = [];
    const add = (id: string, p: Point | undefined, way?: Way) => {
      if (p && inside(p))
        candidates.push({ id, way, distance: (p[0] - centre[0]) ** 2 + (p[1] - centre[1]) ** 2 });
    };
    for (const id of ids) add(id, positions.get(id));
    for (const way of look.exits) {
      const name = (way.destination ?? way.name).normalize("NFC").trim();
      const at = layout.places[name]?.at;
      if (at && layout.kind !== "card") {
        const [x, y] = pointOf(at);
        add(name, [x - origin[0], y - origin[1]], way);
      }
    }
    return { frame, positions, candidates, anchor };
  };

  const crop = layout && framed(layout);
  const plain = (): Candidate[] => {
    const preferred = new Set(anchors);
    return ids.map((id) => ({ id, distance: preferred.has(id) ? 0 : 1 }));
  };
  const anchor = crop?.anchor;
  const ranked = (crop?.candidates ?? plain()).sort(
    (a, b) =>
      a.distance - b.distance ||
      Number(b.id === anchor) - Number(a.id === anchor) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  if (!crop) for (const way of look.exits) ranked.push({ id: way.name, way, distance: Infinity });
  const exits: Way[] = [];
  const inFrame = new Set(ranked.filter((c) => !c.way).map(({ id }) => id));
  const selected = new Set<string>();

  const subset = () => ({
    ...answer,
    inventory: answer.inventory.filter((item) => selected.has(item.id)),
    look: {
      ...look,
      entities: look.entities.filter((item) => selected.has(item.id)),
      exits: [...exits],
    },
    people: people.filter((p) => selected.has(p.id)),
    ...(answer.visibleFacts && {
      visibleFacts: answer.visibleFacts.filter(
        (f) => f.subject === "here" || selected.has(f.subject),
      ),
    }),
  });
  let chosen: ReturnType<typeof paintingSubject>;
  const accept = () => {
    const part = subset();
    const closeUp = crop && {
      frame: crop.frame,
      spots: Object.fromEntries([...crop.positions].filter(([id]) => selected.has(id))),
    };
    const scene = paintingScene(part, { ...art, ...closeUp });
    if (!scene || !fits(scene)) return false;
    chosen = { scene, part, ...(closeUp && { closeUp }) };
    return true;
  };
  if (!accept()) return { scene: whole };
  for (const { id, way } of ranked) {
    if (way) {
      exits.push(way);
      if (!accept()) exits.pop();
      continue;
    }
    if (selected.has(id)) continue;
    const group = new Set<string>();
    let current: string | undefined = id;
    while (current !== undefined && !selected.has(current)) {
      if (
        !inFrame.has(current) ||
        group.has(current) ||
        (current !== id && !containers.has(current))
      )
        break;
      group.add(current);
      current = containers.get(current);
    }
    if (current !== undefined && !selected.has(current)) continue;
    for (const member of group) selected.add(member);
    if (!accept()) for (const member of group) selected.delete(member);
  }
  return chosen;
}
