// test-tier: 0
// test-seconds: 0.5
// test-claim: Every player command and timed variant has a play tool.

import "@clockgrove/application";
import { VISITOR_ACT_KINDS } from "@clockgrove/kernel";
import { expect, expectTypeOf, it } from "vitest";
import type { VisitorFamilies } from "../../../packages/application/src/visitor/family.js";
import { visitorFamilies } from "../../../packages/application/src/visitor/registered.js";
import "../src/guest-tools/index.js";
import { playedActs } from "../src/guest-tools/played-acts.js";
import { guestTools } from "../src/guest-tools/registry.js";
import { retryableCommands } from "../src/guest-tools/shared-play.js";

// A new variant of a shared command must be checked even if it reuses an existing clock length.
type Kinds<T> = T extends object ? Extract<T[keyof T], { kind: string }>["kind"] : never;
type Variants = {
  [F in keyof VisitorFamilies as Kinds<VisitorFamilies[F]> extends never ? never : F]: Kinds<
    VisitorFamilies[F]
  >;
};
const variants = {
  amounts: [
    "amount-divide",
    "amount-join",
    "amount-single",
    "amount-give",
    "amount-make",
    "amount-clash",
  ],
  care: [
    "condition",
    "drink",
    "eat",
    "fatal",
    "harm-agreement",
    "injure",
    "lasting",
    "observe",
    "remove",
    "treat",
    "wear",
  ],
  carrying: ["pickup", "drop", "give", "accept-gift", "withdraw-gift", "decline-gift"],
  commons: [
    "claim",
    "keep",
    "release",
    "build",
    "describe",
    "share",
    "exclude",
    "unexclude",
    "access",
    "make",
    "name",
    "propose",
    "vote",
    "tell-vote",
  ],
  damage: ["hit", "mend", "strike"],
  deliveries: [
    "delivery-offer",
    "delivery-accept",
    "delivery-decline",
    "delivery-withdraw",
    "delivery-release",
  ],
  elements: ["pour", "hold"],
  fastening: ["fasten", "unfasten", "force", "bar", "brace"],
  games: [
    "game-account",
    "game-orders",
    "game-choose",
    "game-withdraw",
    "game-hint",
    "game-pass",
    "game-start",
    "game-invite",
    "game-join",
    "game-give-up",
    "game-agree",
  ],
  holding: ["pass", "show", "play", "lay", "draw-card"],
  knowing: ["teach", "read"],
  lifting: [
    "lift",
    "hold-for",
    "accept",
    "decline",
    "let-go",
    "leg-up",
    "steady",
    "hold-open",
    "ask-hold",
    "accept-hold",
    "decline-hold",
    "end-hold",
  ],
  ordering: ["order", "question", "detain", "hear"],
  owning: ["own-claim", "own-keep", "own-release", "own-allow", "own-disallow"],
  plots: [
    "plot-claim",
    "plot-release",
    "plot-allow",
    "plot-water",
    "plot-harvest",
    "plot-clear",
    "plot-plant",
    "plot-fill",
  ],
  putting: ["placeInContainer", "removeFromContainer"],
  sensing: ["listen", "touch", "smell", "taste", "light", "extinguish", "hide"],
  shops: [
    "shop-buy",
    "shop-sell",
    "shop-work",
    "shop-rent",
    "stall-post",
    "stall-withdraw",
    "stall-buy",
  ],
  sounding: ["sing", "hum", "whistle", "call", "knock", "clap", "noise"],
  speech: ["say", "emote", "whisper"],
  standing: ["lift", "follow", "task", "until", "wait", "work", "stop"],
  trades: ["trade-offer", "trade-accept", "trade-decline", "trade-withdraw"],
  undoing: ["undo", "undo-agree", "undo-decline", "undo-replace", "undo-return", "undo-save"],
} as const;
type Listed = { -readonly [F in keyof typeof variants]: (typeof variants)[F][number] };

const exceptions = new Map([["answer", "The resident answers in its own voice."]]);

it("covers every application visitor command and act with a play tool", () => {
  expectTypeOf<Listed>().toEqualTypeOf<Variants>();
  const tools = new Set(guestTools.flatMap((t) => t.names));
  expect(tools.has("play_act")).toBe(true);
  const acts = new Set(playedActs.keys());
  // The object use named strike cannot target a player.
  expect(acts.has("strike")).toBe(true);
  const choices = (act: string, field: string) =>
    (playedActs.get(act)?.properties[field]?.enum ?? []) as string[];
  const carrying = choices("carry", "act");
  for (const reply of ["accept", "decline", "withdraw"])
    if (carrying.includes(reply)) carrying.push(reply + "-gift");
  const order = choices("order", "act");
  // Every tending verb and pack-defined name must pass the same open use field.
  expect(playedActs.get("use")?.properties.use).toEqual({ type: "string", minLength: 1 });
  const use = ["show", "feed", "lead", "unlead", "bind"];
  const covered = new Set([...acts, ...carrying, ...order, ...use]);
  for (const [name, alias] of Object.entries({
    placeInContainer: "put",
    removeFromContainer: "take-out",
    move: "go",
    referee: "attempt",
  }))
    if (acts.has(alias)) covered.add(name);
  for (const [name, tool] of Object.entries({
    join: "play_join",
    leave: "play_leave",
    withdraw: "play_media_delete",
    undo: "play_undo",
    "undo-agree": "play_undo",
    "undo-decline": "play_undo",
    "undo-replace": "play_undo",
    "undo-return": "play_undo",
    "undo-save": "play_undo",
  }))
    if (tools.has(tool)) covered.add(name);
  for (const kind of variants.care) expect(acts.has(kind), kind).toBe(true);
  expect(choices("harm-agreement", "choice")).toEqual(["present", "including-away", "withdraw"]);
  covered.add("care");
  const commands = new Set(visitorFamilies.flatMap((f) => f.commands));
  for (const type of commands) {
    const name = type.slice("visitor.".length);
    if (exceptions.has(name)) continue;
    if (name !== "withdraw") expect(retryableCommands.has(type), type).toBe(true);
    if (!["mobility", "commons", "sense"].includes(name))
      expect(covered.has(name), type).toBe(true);
  }
  expect(VISITOR_ACT_KINDS.filter((k) => !covered.has(k) && !exceptions.has(k))).toEqual([]);
  const { sounding, standing, holding, ordering, ...direct } = variants;
  for (const kind of Object.values(direct).flat()) expect(covered.has(kind), kind).toBe(true);
  for (const kind of holding)
    expect(acts.has(kind === "play" ? "play-piece" : kind), kind).toBe(true);
  expect([...order].sort()).toEqual(ordering.map((k) => (k === "order" ? "send" : k)).sort());
  expect([...choices("sound", "sound")].sort()).toEqual([...sounding].sort());
  const instructions = playedActs.get("stand")?.properties.instruction?.oneOf as {
    properties: { kind: { const: string } };
  }[];
  expect(instructions.map((i) => i.properties.kind.const).sort()).toEqual([...standing].sort());
  const asking = ["go", "take", "drop", "give", "use", "light", "extinguish", "teach"] as const;
  expectTypeOf<(typeof asking)[number]>().toEqualTypeOf<
    VisitorFamilies["asking"]["asked"]["act"]["kind"]
  >();
  expect(choices("ask", "act")).toEqual(expect.arrayContaining(["quiet", ...asking]));
});
