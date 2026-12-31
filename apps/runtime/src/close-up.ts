import { type PrivateGameAnswer } from "@clockgrove/client";
import {
  type PaintingScene,
  type PictureArt,
  paintingFit,
  paintingScene,
  pictureLighting,
} from "@clockgrove/contracts";

type Point = readonly [number, number];

export interface PaintingLayout {
  readonly style: string;
  readonly keys: readonly string[];
  readonly slots: { you: Point; things: readonly Point[]; people: readonly Point[] };
  readonly places: Readonly<Record<string, { sign: string }>>;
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
): { scene: PaintingScene; part?: PrivateGameAnswer } | undefined {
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
  const anchors = new Set(focus);
  if (answer.performed) anchors.add(answer.performed.target);
  for (const item of answer.inventory) anchors.add(item.id);
  const slots = layout?.slots;
  const positions = new Map<string, Point | undefined>();
  let next = 0;
  for (const item of look.entities) {
    const spot = art.spots && Object.hasOwn(art.spots, item.id) ? art.spots[item.id] : undefined;
    positions.set(item.id, spot ?? slots?.things[next++]);
  }
  people.forEach(({ id }, i) =>
    positions.set(id, art.spots && Object.hasOwn(art.spots, id) ? art.spots[id] : slots?.people[i]),
  );
  const centres = [...positions].flatMap(([id, point]) =>
    point && anchors.has(id) ? [point] : [],
  );
  if (!centres.length) centres.push(slots?.you ?? [0, 0]);
  const distance = (point: Point | undefined) =>
    point
      ? centres.reduce(
          (best, [x, y]) => Math.min(best, (x - point[0]) ** 2 + (y - point[1]) ** 2),
          Infinity,
        )
      : Infinity;
  const ranked = [...positions]
    .map(([id, point]) => ({ id, anchor: anchors.has(id), distance: distance(point) }))
    .sort(
      (a, b) =>
        Number(b.anchor) - Number(a.anchor) || a.distance - b.distance || (a.id < b.id ? -1 : 1),
    );
  const selected = new Set<string>();
  const exits: (typeof look.exits)[number][] = [];
  const light = pictureLighting(answer);
  const subset = () => ({
    ...light,
    ...answer,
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
  let chosen: { scene: PaintingScene; part: PrivateGameAnswer } | undefined;
  const accept = () => {
    const part = subset();
    const scene = paintingScene(part, art);
    if (!scene || !fits(scene)) return false;
    chosen = { scene, part };
    return true;
  };
  if (!accept()) return { scene: whole };
  const containers = new Map(look.entities.map((item) => [item.id, item.container?.id]));
  for (const { id } of ranked) {
    if (selected.has(id)) continue;
    const group = new Set<string>();
    let current: string | undefined = id;
    while (current !== undefined && !selected.has(current)) {
      if (group.has(current) || (current !== id && !containers.has(current))) break;
      group.add(current);
      current = containers.get(current);
    }
    if (current !== undefined && !selected.has(current)) continue;
    for (const member of group) selected.add(member);
    if (!accept()) for (const member of group) selected.delete(member);
  }
  for (const way of look.exits) {
    exits.push(way);
    if (!accept()) exits.pop();
  }
  return selected.size || exits.length ? chosen : { scene: whole };
}
