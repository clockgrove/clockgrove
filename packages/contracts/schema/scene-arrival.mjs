import { z } from "zod";
import { connectionSchemas } from "./scene-connection.mjs";

const scope = connectionSchemas.TicketRequest;
const revision = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);
const milestones = [
  "route_resolving",
  "identity_resolved",
  "membership_authorized",
  "joining_space",
  "snapshot_ready",
  "critical_assets_ready",
  "scene_ready",
];
const progress = (completed) =>
  z.strictObject({
    completed: z.literal(completed),
    total: z.literal(milestones.length - 1),
    resumeToken: z.string().min(1),
  });
const common = (state, completed) => ({
  requestId: z.string().min(1),
  state: z.literal(state),
  progress: progress(completed),
});
const ready = {
  ...common("text_ready", milestones.length - 1),
  scope,
  projectionRevision: revision,
  terminal: z.literal(true),
};

/** Arrival progress is tied to its milestone, rather than an independent numeric relation. */
export const arrivalSchemas = {
  WorldBootState: z.union([
    ...milestones.map((state, completed) =>
      z.strictObject({
        ...common(state, completed),
        ...(completed === 0 ? { route: z.string().min(1) } : { scope }),
        ...(completed >= 4 ? { projectionRevision: revision } : {}),
        ...(state === "scene_ready" ? { terminal: z.literal(true) } : {}),
      }),
    ),
    z.strictObject({ ...ready, reason: z.enum(["assets_unavailable", "renderer_unavailable"]) }),
    z.strictObject({
      ...ready,
      reason: z.literal("presentation_refused"),
      refusal: z.string().min(1),
    }),
  ]),
};
