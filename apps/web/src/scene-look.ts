import {
  ContractDecodeError,
  decodePackPresentation,
  decodeSceneMaterialDelivery,
  type LivingPose,
  type PackPresentation,
  type PackSurfacePresentation,
  type SceneMaterialDelivery,
  type ScenePresentationBinding,
  type SceneProjection,
  type SceneSurfaceHost,
  type SceneSurfaceMark,
  type SceneSurfaces,
  type SceneSurfaceZone,
  type SurfaceDecalBudgets,
  type SurfaceTierTreatments,
  surfaceDecalRefusal,
} from "@clockgrove/contracts";

/**
 * One world's presentation record, as its `runtime.json` lists it: the pack's presentation, the
 * drawable `asset/family` pairs, the generated materials by `asset/family` and the activity families.
 */
export interface WorldPresentation {
  readonly presentation: PackPresentation;
  readonly drawable: readonly string[];
  readonly materials?: Readonly<Record<string, SceneMaterialDelivery>>;
  readonly activity: {
    readonly families: readonly string[];
    readonly moving: string;
    readonly shelter: string;
    readonly arrived: string;
    readonly seeking: string;
  };
}

function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new ContractDecodeError(path, "expected array");
  value.forEach((item, i) => {
    if (typeof item !== "string") throw new ContractDecodeError(`${path}[${i}]`, "expected string");
  });
  return value;
}
function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError(path, "expected object");
  return value as Record<string, unknown>;
}

/**
 * The presentation document `{presentationVersion: 1, presentations: [...]}`; other top-level keys
 * (a world's `runtime.json` also holds the runtime's model and approver) are not the client's.
 */
export function decodeWorldPresentations(value: unknown): WorldPresentation[] {
  const document = object(value, "document");
  if (document.presentationVersion !== 1)
    throw new ContractDecodeError("presentationVersion", "expected 1");
  if (!Array.isArray(document.presentations))
    throw new ContractDecodeError("presentations", "expected array");
  return document.presentations.map((item: unknown, i) => {
    const path = `presentations[${i}]`;
    const v = object(item, path);
    const presentation = decodePackPresentation(v.presentation, `${path}.presentation`);
    const activity = object(v.activity, `${path}.activity`);
    const word = (key: string): string => {
      const field = activity[key];
      if (typeof field !== "string")
        throw new ContractDecodeError(`${path}.activity.${key}`, "expected string");
      return field;
    };
    const materials =
      v.materials === undefined ? undefined : object(v.materials, `${path}.materials`);
    return {
      presentation,
      drawable: strings(v.drawable, `${path}.drawable`),
      activity: {
        families: strings(activity.families, `${path}.activity.families`),
        moving: word("moving"),
        shelter: word("shelter"),
        arrived: word("arrived"),
        seeking: word("seeking"),
      },
      ...(materials === undefined
        ? {}
        : {
            materials: Object.fromEntries(
              Object.entries(materials).map(([key, material]) => [
                key,
                decodeSceneMaterialDelivery(material, `${path}.materials.${key}`),
              ]),
            ),
          }),
    };
  });
}

/** The placed presentation effects the live scene may show; the client decides from weather and clock. */
export type SceneEffectRole = "puddle" | "lantern" | "window";
/** One placed effect of the installed pack's presentation, at a pose in a projected frame. */
export interface SceneEffect {
  readonly role: SceneEffectRole;
  readonly assetId: string;
  readonly animationFamily: string;
  readonly pose: LivingPose;
}
export interface SceneLighting {
  readonly directional: readonly {
    readonly kind: "sun" | "moon";
    readonly direction: readonly [number, number, number];
    readonly colour: string;
    readonly intensity: number;
  }[];
  readonly placed: readonly {
    readonly kind: "lantern" | "window";
    readonly pose: LivingPose;
    readonly colour: string;
    readonly intensity: number;
    readonly rangeMetres: number;
  }[];
  readonly weatherIntensity: number;
  readonly gradingKey: string;
  readonly environment?: {
    readonly daylight: number;
    readonly ambientColour: string;
    readonly ambientIntensity: number;
    readonly backgroundColour: string;
    readonly fogColour: string;
    readonly gradeColour: string;
  };
}
/** Default presentation policy for #184: a canonical 24-hour cycle with two-hour
 * dawn/dusk transitions centred on 06:00/18:00. No wall-clock time enters the rig. */
export function defaultSceneLighting(
  simulationTime: bigint,
  weather: { readonly rainIntensity: number },
  effects: readonly SceneEffect[],
): SceneLighting {
  const day = 86_400_000n;
  const phase = Number(((simulationTime % day) + day) % day) / Number(day);
  const angle = phase * Math.PI * 2 - Math.PI / 2;
  const direction: [number, number, number] = [Math.cos(angle), 0, -Math.sin(angle)];
  const horizon = Math.sin(Math.PI / 12);
  const t = Math.max(0, Math.min(1, (Math.sin(angle) + horizon) / (2 * horizon)));
  const daylight = t * t * (3 - 2 * t);
  const twilight = 4 * daylight * (1 - daylight);
  const mix = (from: string, to: string, amount: number): string => {
    const channels = [1, 3, 5].map((offset) => {
      const a = Number.parseInt(from.slice(offset, offset + 2), 16);
      const b = Number.parseInt(to.slice(offset, offset + 2), 16);
      return Math.round(a + (b - a) * amount)
        .toString(16)
        .padStart(2, "0");
    });
    return `#${channels.join("")}`;
  };
  return {
    directional: [
      {
        kind: "sun",
        direction,
        colour: mix("#fff1d6", "#ff9966", twilight),
        intensity: Math.PI * daylight,
      },
      {
        kind: "moon",
        direction: direction.map((v) => -v) as [number, number, number],
        colour: "#cbdcff",
        intensity: Math.PI * 0.25 * (1 - daylight),
      },
    ],
    placed: effects.flatMap((effect) =>
      effect.role === "puddle"
        ? []
        : [
            {
              kind: effect.role,
              pose: effect.pose,
              colour: "#ffb966",
              intensity: 1500 * (1 - daylight),
              rangeMetres: 14.4,
            },
          ],
    ),
    weatherIntensity: weather.rainIntensity / 10_000,
    gradingKey:
      daylight === 0
        ? "night"
        : daylight === 1
          ? weather.rainIntensity > 0
            ? "overcast"
            : "day"
          : phase < 0.5
            ? "dawn"
            : "dusk",
    environment: {
      daylight,
      ambientColour: mix("#9caeca", "#ffffff", daylight),
      ambientIntensity: Math.PI * (0.4 + 0.6 * daylight),
      backgroundColour: mix("#192b20", "#3f6b3a", daylight),
      fogColour: mix("#25334c", "#43534b", daylight),
      gradeColour: mix(mix("#d6dfff", "#ffffff", daylight), "#ffd6b0", twilight),
    },
  };
}

/** One labelled zone's look (issue 267): its feed facts with its band treatments and sentence. */
export interface LookedSurfaceZone {
  readonly zoneId: string;
  readonly label: string;
  readonly host: SceneSurfaceHost;
  readonly channels: SceneSurfaceZone["channels"];
  readonly treatments: readonly {
    readonly channel: string;
    readonly band: string;
    readonly tiers: SurfaceTierTreatments;
  }[];
  /** The zone's ring of recent marks, oldest first. */
  readonly marks: readonly SceneSurfaceMark[];
  /** The text path's sentence; null when no current band has a treatment. */
  readonly sentence: string | null;
}
/** The look of a scene's surfaces under its pack's presentation: only the zones it labels. */
export interface LookedSurfaces {
  readonly decals: SurfaceDecalBudgets;
  readonly zones: readonly LookedSurfaceZone[];
}

/**
 * The look of the feed's surfaces under the pack's surface presentation, refusing (naming the
 * tier's budget) a presentation whose decal budget cannot hold the labelled zones' marks.
 */
function lookSurfaces(
  surfaces: SceneSurfaces,
  presented: PackSurfacePresentation,
  labelOf: (objectId: string) => string,
): LookedSurfaces {
  const labels = new Map(presented.zones.map((zone) => [zone.zoneId, zone.label]));
  const labelled = surfaces.zones.filter((zone) => labels.has(zone.zoneId));
  const refusal = surfaceDecalRefusal(
    presented,
    labelled.map(({ zoneId, channels, markCapacity }) => ({
      zoneId,
      channels: channels.map((entry) => entry.channel),
      markCapacity,
    })),
  );
  if (refusal !== undefined)
    throw new ContractDecodeError(
      `surfaces.decals.${refusal.tier}`,
      `SURFACE_DECAL_BUDGET_EXCEEDED: holds ${refusal.budget} of ${refusal.required} marks`,
    );
  const zones = labelled.map((zone): LookedSurfaceZone => {
    const label = labels.get(zone.zoneId) as string;
    // Treatments in channel order, then in the channel's band order.
    const treatments = zone.channels.flatMap(({ channel, bands }) =>
      bands.flatMap((band) => {
        const treatment = presented.treatments.find(
          (item) => item.channel === channel && item.band === band,
        );
        return treatment === undefined ? [] : [treatment];
      }),
    );
    const marker = zone.marks.at(-1)?.actorId ?? null;
    const phrases = treatments.map((treatment) => treatment.phrase).join(", ");
    const sentence =
      treatments.length === 0
        ? null
        : marker === null
          ? `${label} ${phrases}.`
          : `${label} ${phrases}; most recently by ${labelOf(marker)}.`;
    return {
      zoneId: zone.zoneId,
      label,
      host: zone.host,
      channels: zone.channels,
      treatments: treatments.map(({ channel, band, tiers }) => ({ channel, band, tiers })),
      marks: zone.marks,
      sentence,
    };
  });
  return { decals: presented.decals, zones };
}

/** The feed's facts with the look the web client derives from them and the world's presentation. */
export type LookedScene = Omit<SceneProjection, "presentationBindings" | "surfaces"> & {
  readonly surfaces?: LookedSurfaces;
  readonly effects?: readonly SceneEffect[];
  readonly lighting?: SceneLighting;
  readonly presentationBindings: readonly (ScenePresentationBinding & {
    readonly material?: SceneMaterialDelivery;
  })[];
};

/**
 * The look of `projection` under the record of its installed pack: a puddle at the floored midpoint
 * of every route, a lantern or window at its projected object's pose, each binding's material for
 * its family, lighting when the record carries materials and the surfaces' look when it presents
 * surfaces. No record, no look.
 */
export function lookScene(
  projection: SceneProjection,
  presentations: readonly WorldPresentation[],
): LookedScene {
  const {
    effects: _effects,
    lighting: _lighting,
    surfaces,
    ...facts
  } = projection as SceneProjection & Partial<Pick<LookedScene, "effects" | "lighting">>;
  const bare = projection.presentationBindings.map(
    ({ material: _material, ...binding }: ScenePresentationBinding & { material?: unknown }) =>
      binding,
  );
  const record =
    projection.pack === undefined
      ? undefined
      : presentations.find((item) => item.presentation.pack.id === projection.pack?.id);
  if (record === undefined) return { ...facts, presentationBindings: bare };
  const byId = new Map(projection.entities.map((entity) => [entity.objectId, entity]));
  const effects: SceneEffect[] = [];
  for (const { role, assetId, animationFamily, objectId } of record.presentation.effects) {
    if (role === "puddle") {
      for (const { frameId, frameVersion, from, to } of projection.routes ?? []) {
        const coordinates = from.map((value, axis) =>
          String((BigInt(value) + BigInt(to[axis] as string)) >> 1n),
        );
        effects.push({
          role,
          assetId,
          animationFamily,
          pose: { frameId, frameVersion, coordinates },
        });
      }
    } else if (role === "lantern" || role === "window") {
      const entity = objectId === null ? undefined : byId.get(objectId);
      if (entity === undefined) continue;
      const { frameId, frameVersion, coordinates } = entity.pose;
      effects.push({
        role,
        assetId,
        animationFamily,
        pose: { frameId, frameVersion, coordinates },
      });
    }
  }
  const defaults = new Map(record.presentation.bindings.map((item) => [item.objectId, item]));
  const presentationBindings = bare.map((binding) => {
    const pack = defaults.get(binding.objectId);
    const material =
      record.materials?.[`${binding.assetId}/${binding.animationFamily}`] ??
      (pack !== undefined && binding.animationFamily === pack.animationFamily
        ? pack.material
        : undefined);
    return material === undefined ? binding : { ...binding, material };
  });
  const presented = record.presentation.surfaces;
  const labels = new Map<string, string>([
    ...projection.entities.map((entity) => [entity.objectId, entity.presentation.label] as const),
    ...bare.map((binding) => [binding.objectId, binding.accessibilityLabel] as const),
  ]);
  const looked =
    surfaces === undefined || presented === undefined
      ? undefined
      : lookSurfaces(surfaces, presented, (id) => labels.get(id) ?? id);
  const lit =
    record.materials !== undefined ||
    record.presentation.bindings.some((item) => item.material !== undefined);
  return {
    ...facts,
    presentationBindings,
    ...(looked === undefined ? {} : { surfaces: looked }),
    ...(effects.length === 0 ? {} : { effects }),
    ...(lit
      ? { lighting: defaultSceneLighting(projection.simulationTime, projection.weather, effects) }
      : {}),
  };
}
