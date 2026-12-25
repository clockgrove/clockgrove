import type { SceneProjection } from "@clockgrove/client";
import type { ConfrontationDeclaration } from "@clockgrove/domain";

export interface LayoutEntry {
  id: string;
  sourceId: string;
  at: number[];
  sentence?: string;
  /** What the page says of a thing whose photo, recording or film it can't give. */
  withheld?: string;
  collider?: { kind: "box"; size: number[]; at: number[] };
}
export interface Layout {
  view: { size: number[]; dimension: "2d" | "3d"; camera?: string };
  places: LayoutEntry[];
  objects: LayoutEntry[];
  actors: LayoutEntry[];
}
export interface Cue {
  highlight?: string;
  soundCueId?: string;
  caption?: string;
}
export type CueTable = Readonly<Record<string, Cue>>;
export interface TargetPack {
  artifact: unknown;
  source: unknown;
  scenario: { steps: unknown[]; variants?: { name: string; steps: unknown[] }[] };
  layout: Layout;
  cues: CueTable;
  confrontations?: readonly ConfrontationDeclaration[];
}
export interface Feedback {
  format: "world-feedback/1";
  pack: { id: string; version: string };
  playerId: string;
  note: string;
  position: string[];
  tick: string;
  nearest: { id: string; label: string } | null;
  screenshot: { mimeType: "image/png"; base64: string };
  commands: unknown[];
}
/** Engine adapters supply their own image capture and feedback-file sink. No browser types cross it. */
export interface GameTarget {
  loadPack(pack: TargetPack): Promise<void>;
  renderState(state: SceneProjection): void;
  applyCues(cues: readonly Cue[]): void;
  face?(direction: -1 | 1): void;
  captureFeedback(record: Omit<Feedback, "screenshot">): Promise<Feedback>;
}
