// test-tier: 0
// test-seconds: 0.5
// test-claim: Every player command and timed variant has a play tool.

import "@clockgrove/application";
import { VISITOR_ACT_KINDS } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { visitorFamilies } from "../../../packages/application/src/visitor/registered.js";
import "../src/guest-tools/index.js";
import { playedActs } from "../src/guest-tools/played-acts.js";
import { guestTools } from "../src/guest-tools/registry.js";
import { retryableCommands } from "../src/guest-tools/shared-play.js";

const exceptions = new Map([
  ["answer", "A resident answers in its own voice."],
  ["care", "Body care is outside the player surface in #2549."],
]);
it("covers every application visitor command and act with a play tool", () => {
  const tools = new Set(guestTools.flatMap((t) => t.names));
  expect(tools.has("play_act")).toBe(true);
  const commands = new Set(visitorFamilies.flatMap((f) => f.commands));
  const missing = [...commands].filter(
    (type) =>
      !retryableCommands.has(type) &&
      !exceptions.has(type.slice(8)) &&
      !(type === "visitor.withdraw" && tools.has("play_media_delete")),
  );
  expect(missing).toEqual([]);
  const acts = new Set(playedActs.keys());
  expect(VISITOR_ACT_KINDS.filter((k) => !acts.has(k) && !exceptions.has(k))).toEqual([]);
});
