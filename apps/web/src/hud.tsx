import type {
  LivingScene,
  WorldClock,
  WorldFeedCategory,
  WorldModeState,
  WorldStatus,
} from "@clockgrove/contracts";
import { useEffect, useState } from "react";
import { flashbackOpener } from "./flashback.js";
import { Portrait } from "./portrait.js";
import type { SceneSession } from "./scene-api.js";
import type { LookedScene } from "./scene-look.js";
import { useEntityRail, useFeedSheet, useLiveTier, useSceneView } from "./scene-state.js";
import { whyOpener } from "./why.js";
import { attachFirstGesture, browserAudioHost, loadAudioIndex, WorldAudio } from "./world-audio.js";

/** A time of day on a 24-hour face, scaled from the pack's day length. */
function clockFace(timeOfDayMs: string, dayLengthMs: string): string {
  const minutes = (BigInt(timeOfDayMs) * 1440n) / BigInt(dayLengthMs);
  const pad = (value: bigint) => value.toString().padStart(2, "0");
  return `${pad(minutes / 60n)}:${pad(minutes % 60n)}`;
}

function dayText(clock: WorldClock): string {
  return clock.day === null || clock.timeOfDayMs === null || clock.dayLengthMs === null
    ? `Day unavailable, simulation time ${clock.simulationTime} ms`
    : `Day ${clock.day}, ${clockFace(clock.timeOfDayMs, clock.dayLengthMs)}`;
}

/** Rain is canonical basis points (0 through 10000); it is named in words, never by color alone. */
export function weatherText(scene: LivingScene): string {
  const rain = scene.weather.rainIntensity;
  return rain === 0 ? "Dry" : `Rain ${rain / 100}%`;
}

const MODE_LABELS: Readonly<Record<Exclude<WorldModeState["mode"], "active">, string>> = {
  restricted: "Restricted: characters make no model or tool calls",
  read_only: "Read-only: the world can be watched, not acted in",
  paused: "Play paused: no actions and no model or tool calls",
};

/** The world's mode, set by its developer, and the reason they gave, its `_` read as spaces. */
export function worldModeText(state: WorldModeState): string | undefined {
  if (state.mode === "active") return undefined;
  const label = MODE_LABELS[state.mode];
  return state.reason === null ? label : `${label} (${state.reason.replaceAll("_", " ")})`;
}

/** The HUD's centered world clock and weather, from canonical state only. */
export function WorldClockHud({
  status,
  scene,
}: {
  readonly status: WorldStatus | "unavailable" | undefined;
  readonly scene: LivingScene;
}) {
  const clock = typeof status === "object" ? status.clock : undefined;
  // A clock read for an earlier revision than the scene is shown as updating, never as current.
  const behind = typeof status === "object" && BigInt(status.revision) < BigInt(scene.revision);
  const modeState = typeof status === "object" ? status.mode : undefined;
  const mode = modeState === undefined ? undefined : worldModeText(modeState);
  return (
    <section className="rw-clock" aria-label="World clock" aria-busy={behind}>
      <span className="rw-clock-time">
        {clock ? dayText(clock) : status === "unavailable" ? "Clock unavailable" : "Clock loading"}
        {behind && ", updating"}
      </span>
      <span className="rw-clock-state" data-run-state={clock?.runState}>
        {clock ? (clock.runState === "running" ? "Running" : "Paused") : ""}
      </span>
      <span className="rw-clock-speed">{clock ? `Speed ×${clock.speed}` : ""}</span>
      {mode !== undefined && (
        <span className="rw-world-mode" role="status" data-world-mode={modeState?.mode}>
          {mode}
        </span>
      )}
      <span className="rw-clock-weather" data-rain={scene.weather.rainIntensity > 0}>
        {weatherText(scene)}
      </span>
    </section>
  );
}

/**
 * Issue 474: the world's audio follows the committed projection, canvas or text path alike, and
 * starts on the viewer's first gesture; the visible toggle mutes it, remembered in browser storage.
 * A world whose reviewed output has no `audio.json` shows no control.
 */
export function SoundControl({ projection }: { readonly projection: LookedScene | undefined }) {
  const [audio, setAudio] = useState<WorldAudio | undefined>(undefined);
  const [muted, setMuted] = useState(false);
  const tier = useLiveTier((live) => live.tier);
  useEffect(() => {
    let active = true;
    let created: WorldAudio | undefined;
    let detach = () => {};
    void loadAudioIndex().then((index) => {
      if (!active || index === undefined) return;
      const engine = new WorldAudio(index, browserAudioHost());
      created = engine;
      detach = attachFirstGesture(globalThis, () => engine.gesture());
      setMuted(engine.muted);
      setAudio(engine);
    });
    return () => {
      active = false;
      detach();
      created?.destroy();
    };
  }, []);
  useEffect(() => {
    if (audio && tier) audio.setTier(tier);
  }, [audio, tier]);
  useEffect(() => {
    if (audio && projection) audio.present(projection);
  }, [audio, projection]);
  if (!audio) return null;
  return (
    <button
      type="button"
      className="rw-sound"
      aria-pressed={muted}
      onClick={() => {
        audio.setMuted(!muted);
        setMuted(!muted);
      }}
    >
      Mute sound
    </button>
  );
}

export const CATEGORY_LABELS: Readonly<Record<WorldFeedCategory, string>> = {
  weather: "Weather",
  routine: "Routine",
  wellbeing: "Wellbeing",
  growth: "Growth",
  movement: "Movement",
  portal: "Portal",
  resource: "Resource",
  lifecycle: "Lifecycle",
  object: "New object",
};

/** The time an event happened, as the HUD shows the clock. */
export function eventTime(simTimeMs: bigint, clock: WorldClock | undefined): string {
  if (!clock || clock.dayLengthMs === null) return `${simTimeMs} ms`;
  const length = BigInt(clock.dayLengthMs);
  return `Day ${simTimeMs / length + 1n}, ${clockFace((simTimeMs % length).toString(), clock.dayLengthMs)}`;
}

type FeedIconKind = "raindrop" | "leaf" | "heart" | "door" | "portrait";

const ICONS: Readonly<
  Record<WorldFeedCategory, { kind: Exclude<FeedIconKind, "portrait">; name: string } | undefined>
> = {
  weather: { kind: "raindrop", name: "Weather" },
  growth: { kind: "leaf", name: "Ecology" },
  resource: { kind: "leaf", name: "Ecology" },
  wellbeing: { kind: "heart", name: "Wellbeing" },
  portal: { kind: "door", name: "Portal" },
  routine: undefined,
  movement: undefined,
  lifecycle: undefined,
  object: undefined,
};

const GLYPHS: Readonly<Record<Exclude<FeedIconKind, "portrait">, string>> = {
  raindrop: "M12 3C9 8 6 11 6 15a6 6 0 0 0 12 0c0-4-3-7-6-12z",
  leaf: "M5 19C5 9 11 5 19 5c0 9-4 14-12 14M5 19l7-7",
  heart: "M12 19C5 14 4 10 4 8a4 4 0 0 1 8-1 4 4 0 0 1 8 1c0 2-1 6-8 11z",
  door: "M6 20V10a6 6 0 0 1 12 0v10zM12 14v2",
};

function FeedIcon({ category, label }: { category: WorldFeedCategory; label: string }) {
  const icon = ICONS[category];
  // Actor activity shows the actor's portrait; no projected binding references portrait art yet.
  if (!icon) return <Portrait className="rw-feed-icon" label={label} />;
  return (
    <span className="rw-feed-icon" data-icon={icon.kind} role="img" aria-label={icon.name}>
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d={GLYPHS[icon.kind]} />
      </svg>
    </span>
  );
}

/**
 * Recent material events from the authorized world-status read, newest first. A row selects the
 * entity it concerns (when in view), opens the entity rail and opens the event's causal record.
 */
export function MaterialFeed({
  session,
  status,
  scene,
}: {
  readonly session: SceneSession;
  readonly status: WorldStatus | "unavailable" | undefined;
  readonly scene: LivingScene;
}) {
  const open = useFeedSheet((sheet) => sheet.open);
  const toggle = useFeedSheet((sheet) => sheet.toggle);
  const select = useSceneView((view) => view.select);
  const labelOf = (objectId: string) =>
    scene.entities.find((entity) => entity.objectId === objectId)?.presentation.label;
  return (
    <section className="rw-feed" aria-label="Event feed" data-open={open}>
      <h2 className="rw-panel-title">Events</h2>
      <button type="button" aria-expanded={open} aria-controls="rw-feed-items" onClick={toggle}>
        {open ? "Collapse event feed" : "Open event feed"}
      </button>
      <ol id="rw-feed-items" hidden={!open}>
        {status === undefined && <li>Events loading.</li>}
        {status === "unavailable" && <li>Events unavailable.</li>}
        {typeof status === "object" && status.feed.length === 0 && <li>No recent events.</li>}
        {typeof status === "object" &&
          status.feed.map((item) => {
            const objectId = item.objectId;
            const label = objectId === null ? undefined : labelOf(objectId);
            const inView = objectId !== null && label !== undefined;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className="rw-feed-item"
                  data-event-id={item.sourceEventIds[0]}
                  data-why-opener={`feed:${item.sourceEventIds[0]}`}
                  onClick={(event) => {
                    if (inView) {
                      select(objectId);
                      useEntityRail.getState().show();
                    }
                    const eventId = item.sourceEventIds[0];
                    if (eventId === undefined) return;
                    whyOpener.current = event.currentTarget;
                    session.explainEvent(eventId);
                  }}
                >
                  <FeedIcon category={item.category} label={label ?? objectId ?? "Actor"} />
                  <span className="rw-feed-text">
                    {item.text}
                    {objectId !== null && !inView && (
                      <span className="rw-feed-muted"> (not in view)</span>
                    )}
                  </span>
                  <time>{eventTime(item.simTimeMs, status.clock)}</time>
                </button>
                {/* Issue 273: tapping an entry's flashback replays the moment it happened. */}
                {item.sourceEventIds[0] !== undefined && (
                  <button
                    type="button"
                    className="rw-feed-flashback"
                    aria-label={`Flashback feed event ${item.sourceEventIds[0]}`}
                    data-flashback-opener={`feed:${item.sourceEventIds[0]}`}
                    onClick={(event) => {
                      const eventId = item.sourceEventIds[0];
                      if (eventId === undefined) return;
                      flashbackOpener.current = event.currentTarget;
                      session.flashback({ eventId });
                    }}
                  >
                    Flashback
                  </button>
                )}
              </li>
            );
          })}
      </ol>
    </section>
  );
}
