import type { SceneProjection } from "@clockgrove/client";
import { feedbackBytes } from "./session.js";
import type { Cue, Feedback, GameTarget, TargetPack } from "./target.js";

/** Smallest on-screen collider outline, larger than the 10-pixel entity marker it surrounds. */
const COLLIDER_MIN_PIXELS = 16;

export class WebGraybox implements GameTarget {
  private pack: TargetPack | undefined;
  private state: SceneProjection | undefined;
  private cues: readonly Cue[] = [];
  private facing: -1 | 1 = 1;
  constructor(
    private canvas: HTMLCanvasElement,
    private captions: HTMLElement,
    private notices?: HTMLElement,
  ) {}
  async loadPack(pack: TargetPack) {
    this.pack = pack;
    // Text of the page, not of the canvas, whose edge or another label could hide it.
    if (this.notices)
      this.notices.textContent = [...pack.layout.objects, ...pack.layout.actors]
        .flatMap(({ sourceId, withheld }) => (withheld ? [`${sourceId}: ${withheld}`] : []))
        .join("\n");
  }
  renderState(state: SceneProjection) {
    this.state = state;
    this.draw();
  }
  face(direction: -1 | 1) {
    this.facing = direction;
    this.draw();
  }
  applyCues(cues: readonly Cue[]) {
    this.cues = cues;
    this.captions.textContent = cues
      .flatMap((cue) => (cue.caption ? [cue.caption] : []))
      .join("\n");
    this.captions.dataset.soundCueIds = cues
      .flatMap((cue) => (cue.soundCueId ? [cue.soundCueId] : []))
      .join(",");
    this.draw();
  }
  private draw() {
    const context = this.canvas.getContext("2d");
    const pack = this.pack;
    const state = this.state;
    if (!context || !pack || !state) return;
    const width = this.canvas.width,
      height = this.canvas.height;
    context.fillStyle = "#e6e8e5";
    context.fillRect(0, 0, width, height);
    const sideOn = pack.layout.view.camera === "side-on";
    const ground = height - 80;
    const [viewWidth, viewHeight] = [pack.layout.view.size[0] || 1, pack.layout.view.size[1] || 1];
    // The player is drawn last so it stays on top of anything sharing its position.
    const [player, ...others] = pack.layout.actors;
    const entries = [
      ...pack.layout.places.map((entry) => ({ entry, kind: "place" })),
      ...pack.layout.objects.map((entry) => ({ entry, kind: "object" })),
      ...others.map((entry) => ({ entry, kind: "actor" })),
      ...(player ? [{ entry: player, kind: "player" }] : []),
    ].map(({ entry, kind }) => ({
      entry,
      kind,
      at: (state.entities.find((entity) => entity.objectId === entry.id)?.pose.coordinates ??
        entry.at) as readonly (number | string)[],
    }));
    // Overhead views fit the declared view, every marker and every collider (#1153), so any
    // safe-integer coordinate stays on the canvas. The view keeps the bounds at least one unit
    // wide, and safe integers keep spans and the scale finite.
    let [left, top, right, bottom] = [0, 0, viewWidth, viewHeight];
    if (!sideOn)
      for (const { entry, at } of entries) {
        const box = entry.collider;
        for (const [x, y] of [
          [Number(at[0]), Number(at[1] ?? 0)],
          ...(box ? [box.at, box.at.map((value, axis) => value + (box.size[axis] ?? 1))] : []),
        ] as number[][]) {
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          [left, right] = [Math.min(left, x!), Math.max(right, x!)];
          [top, bottom] = [Math.min(top, y!), Math.max(bottom, y!)];
        }
      }
    const scale = sideOn
      ? (width - 80) / viewWidth
      : Math.min((width - 80) / (right - left), (height - 80) / (bottom - top));
    const point = (at: readonly (number | string)[]) => [
      40 + (Number(at[0]) - left) * scale,
      sideOn ? ground - Number(at[1] ?? 0) * scale : 40 + (Number(at[1] ?? 0) - top) * scale,
    ];
    context.strokeStyle = "#69746d";
    if (sideOn) {
      // Pixel-aligned, so the 1-pixel line fills the row under the markers' feet exactly.
      context.beginPath();
      context.moveTo(40, ground + 0.5);
      context.lineTo(width - 40, ground + 0.5);
      context.stroke();
    } else {
      const [x, y] = point([0, 0]);
      context.strokeRect(x!, y!, viewWidth * scale, viewHeight * scale);
    }
    context.font = "12px sans-serif";
    const markers = entries.map(({ entry, kind, at }) => {
      const [x, y] = point(at);
      return { entry, kind, x: x!, y: y!, spot: `${Math.round(x!)},${Math.round(y!)}` };
    });
    for (const marker of markers) {
      const { entry, kind, x, y } = marker;
      // Markers sharing a spot nest: earlier ones grow so each later, smaller one leaves a visible
      // band, and their labels stack instead of overlapping.
      const shared =
        kind === "place"
          ? [marker]
          : markers.filter((other) => other.kind !== "place" && other.spot === marker.spot);
      const order = shared.indexOf(marker);
      const size = 10 + 8 * (shared.length - 1 - order);
      context.fillStyle = kind === "player" ? "#205f9e" : kind === "actor" ? "#73528a" : "#68776a";
      if (this.cues.some((cue) => cue.highlight === entry.id)) context.fillStyle = "#e4b943";
      context.strokeStyle = context.fillStyle;
      if (kind === "place") context.strokeRect(x - 12, y - (sideOn ? 24 : 12), 24, 24);
      else context.fillRect(x - size / 2, y - (sideOn ? size : size / 2), size, size);
      if (sideOn && kind === "player") {
        context.beginPath();
        context.moveTo(x + this.facing * 14, y - 18);
        context.lineTo(x + this.facing * 6, y - 23);
        context.lineTo(x + this.facing * 6, y - 13);
        context.closePath();
        context.fill();
      }
      context.fillStyle = "#17231d";
      context.fillText(
        `${kind}: ${entry.sourceId}`,
        x + 12,
        y + (kind === "place" ? -10 : 12 + 14 * order),
      );
    }
    // Colliders are drawn over the markers with a minimum on-screen size, so a one-unit collider
    // still shows as an outline around its entity's marker.
    context.strokeStyle = "#d46742";
    for (const { entry } of markers) {
      if (!entry.collider) continue;
      const [cx, cy] = point(entry.collider.at);
      const width = Math.max(COLLIDER_MIN_PIXELS, entry.collider.size[0]! * scale);
      const height = Math.max(COLLIDER_MIN_PIXELS, (entry.collider.size[1] ?? 1) * scale);
      const centerX = cx! + (entry.collider.size[0]! * scale) / 2;
      const left = Math.round(centerX - width / 2) + 0.5;
      // Side-on colliders stand on their anchor; overhead ones grow around their centre.
      const top = sideOn
        ? Math.round(cy! - height) + 0.5
        : Math.round(cy! + ((entry.collider.size[1] ?? 1) * scale) / 2 - height / 2) + 0.5;
      context.strokeRect(left, top, Math.round(width), Math.round(height));
    }
    context.fillText(`tick ${state.simulationTime}`, 20, height - 15);
  }
  async captureFeedback(record: Omit<Feedback, "screenshot">): Promise<Feedback> {
    const data = this.canvas.toDataURL("image/png");
    const feedback: Feedback = {
      ...record,
      screenshot: { mimeType: "image/png", base64: data.split(",")[1]! },
    };
    const url = URL.createObjectURL(
      new Blob([new Uint8Array(feedbackBytes(feedback))], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `world-feedback-${record.tick}.json`;
    link.click();
    URL.revokeObjectURL(url);
    return feedback;
  }
}
