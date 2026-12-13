import type { SceneProjection } from "@clockgrove/client";
import { feedbackBytes } from "./session.js";
import type { Cue, Feedback, GameTarget, TargetPack } from "./target.js";

export class WebGraybox implements GameTarget {
  private pack: TargetPack | undefined;
  private state: SceneProjection | undefined;
  private cues: readonly Cue[] = [];
  private facing: -1 | 1 = 1;
  constructor(
    private canvas: HTMLCanvasElement,
    private captions: HTMLElement,
  ) {}
  async loadPack(pack: TargetPack) {
    this.pack = pack;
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
    const scale = sideOn
      ? (width - 80) / (pack.layout.view.size[0] || 1)
      : Math.min(
          (width - 80) / (pack.layout.view.size[0] || 1),
          (height - 80) / (pack.layout.view.size[1] || 1),
        );
    const point = (at: readonly (number | string)[]) => [
      40 + Number(at[0]) * scale,
      sideOn ? ground - Number(at[1] ?? 0) * scale : 40 + Number(at[1] ?? 0) * scale,
    ];
    context.strokeStyle = "#69746d";
    if (sideOn) {
      context.beginPath();
      context.moveTo(40, ground);
      context.lineTo(width - 40, ground);
      context.stroke();
    } else
      context.strokeRect(
        40,
        40,
        pack.layout.view.size[0]! * scale,
        pack.layout.view.size[1]! * scale,
      );
    context.font = "12px sans-serif";
    const entries = [
      ...pack.layout.places.map((entry) => ({ entry, kind: "place" })),
      ...pack.layout.objects.map((entry) => ({ entry, kind: "object" })),
      ...pack.layout.actors.map((entry, index) => ({
        entry,
        kind: index === 0 ? "player" : "actor",
      })),
    ];
    for (const { entry, kind } of entries) {
      const entity = state.entities.find((entity) => entity.objectId === entry.id);
      const [x, y] = point(entity?.pose.coordinates ?? entry.at);
      if (entry.collider) {
        const [cx, cy] = point(entry.collider.at);
        context.strokeStyle = "#d46742";
        context.strokeRect(
          cx!,
          sideOn ? cy! - Math.max(2, (entry.collider.size[1] ?? 1) * scale) : cy!,
          Math.max(2, entry.collider.size[0]! * scale),
          Math.max(2, (entry.collider.size[1] ?? 1) * scale),
        );
      }
      context.fillStyle = kind === "player" ? "#205f9e" : kind === "actor" ? "#73528a" : "#68776a";
      if (this.cues.some((cue) => cue.highlight === entry.id)) context.fillStyle = "#e4b943";
      context.strokeStyle = context.fillStyle;
      if (kind === "place") context.strokeRect(x! - 12, y! - (sideOn ? 24 : 12), 24, 24);
      else context.fillRect(x! - 5, y! - (sideOn ? 10 : 5), 10, 10);
      if (sideOn && kind === "player") {
        context.beginPath();
        context.moveTo(x! + this.facing * 14, y! - 18);
        context.lineTo(x! + this.facing * 6, y! - 23);
        context.lineTo(x! + this.facing * 6, y! - 13);
        context.closePath();
        context.fill();
      }
      context.fillStyle = "#17231d";
      context.fillText(`${kind}: ${entry.sourceId}`, x! + 8, y! + (kind === "place" ? -10 : 12));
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
