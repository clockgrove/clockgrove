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
  if (!layout) return { scene: whole };
  const { slots, size, cell } = layout;
  const at = layout.places[whole.place]?.at;
  const origin: Point =
    layout.kind === "card" || !at
      ? [size[0] >> 1, size[1] >> 1]
      : cell
        ? [at[0] * cell + (cell >> 1), at[1] * cell + (cell >> 1)]
        : at;
  const people = answer.people.filter((p) => p.id !== answer.guestId && p.id !== look.selfId);
  const containers = new Map(look.entities.map((item) => [item.id, item.container?.id]));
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
  const position = (id: string) => {
    const seen = new Set<string>();
    let current: string | undefined = id;
    while (current && !seen.has(current)) {
      const point = positions.get(current);
      if (point) return point;
      seen.add(current);
      current = containers.get(current);
    }
    return undefined;
  };
  const anchors = [
    ...focus,
    ...(answer.performed ? [answer.performed.target] : []),
    ...answer.inventory.map((item) => item.id),
  ];
  const anchor = anchors.find((id) => position(id));
  const centre = (anchor && position(anchor)) || slots.you;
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
  const ranked = [...containers.keys(), ...people.map((p) => p.id)]
    .flatMap((id) => {
      const p = position(id);
      return p && inside(p)
        ? [{ id, distance: (p[0] - centre[0]) ** 2 + (p[1] - centre[1]) ** 2 }]
        : [];
    })
    .sort(
      (a, b) =>
        a.distance - b.distance ||
        (a.id === anchor ? -1 : b.id === anchor ? 1 : a.id < b.id ? -1 : 1),
    );
  const inFrame = new Set(ranked.map(({ id }) => id));
  const selected = new Set<string>();

  const subset = () => ({
    ...answer,
    inventory: answer.inventory.filter((item) => selected.has(item.id)),
    look: {
      ...look,
      entities: look.entities.filter((item) => selected.has(item.id)),
      exits: [],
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
    const closeUp = {
      frame,
      spots: Object.fromEntries([...positions].filter(([id]) => selected.has(id))),
    };
    const scene = paintingScene(part, { ...art, ...closeUp });
    if (!scene || !fits(scene)) return false;
    chosen = { scene, part, closeUp };
    return true;
  };
  if (!accept()) return { scene: whole };
  for (const { id } of ranked) {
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
