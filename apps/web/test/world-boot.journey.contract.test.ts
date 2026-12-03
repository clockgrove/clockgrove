import { type BrowserScope, decodeObserverSceneMessage } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import recorded from "../../../packages/client/test/fixtures/scene-messages.json" with {
  type: "json",
};
import {
  bootStatusText,
  reduceBoot,
  routeResolving,
  type WorldBootEvent,
} from "../src/world-boot.js";

// The first snapshot the native runtime sent, recorded by `pnpm record:scene-messages`.
const message = decodeObserverSceneMessage(JSON.parse(recorded.connected.frames.at(-1) ?? ""));
if (message.type !== "snapshot") throw new Error("recording must end in a snapshot");
const first = message;
const scope: BrowserScope = {
  tenantId: first.tenantId,
  worldId: first.worldId,
  timelineId: first.timelineId,
  spaceId: first.spaceId,
};

it("arrives through every milestone, never scene_ready before assets, and reports the text path", () => {
  const revision = first.payload.revision;
  const steps: WorldBootEvent[] = [
    { type: "identify", scope },
    { type: "authorize" },
    { type: "join", scope },
    { type: "snapshot", scope, revision },
    // Held critical assets: a presentation alone, or another boot's renderer, moves nothing.
    { type: "present", requestId: "boot", revision },
    { type: "assets", requestId: "earlier-boot" },
    { type: "assets", requestId: "boot" },
    { type: "present", requestId: "boot", revision },
    // Context loss, a retry whose presentation fails, then a retry that presents again.
    { type: "fallback", requestId: "boot", reason: "renderer_unavailable", revision },
    { type: "fallback", requestId: "boot", reason: "assets_unavailable", revision },
    { type: "present", requestId: "boot", revision },
  ];
  let boot = routeResolving("boot", "/worlds/route");
  const shown = [bootStatusText(boot)];
  for (const event of steps) {
    boot = reduceBoot(boot, event);
    shown.push(bootStatusText(boot));
  }
  expect(shown.filter((text, index) => text !== shown[index - 1])).toEqual([
    "Arrival: resolving world route /worlds/route.",
    "Arrival: identity resolved.",
    "Arrival: membership authorized.",
    "Arrival: joining space.",
    `Arrival: snapshot ready at revision ${revision}.`,
    `Arrival: critical assets ready at revision ${revision}.`,
    `Arrival: scene ready at revision ${revision}.`,
    `Arrival: text scene ready at revision ${revision}; renderer unavailable.`,
    `Arrival: text scene ready at revision ${revision}; assets unavailable.`,
    `Arrival: scene ready at revision ${revision}.`,
  ]);
});
