// test-tier: 0
// test-seconds: 0.5
// test-claim: A guest's MCP client is told the instructions, tools, schemas, descriptions and
//   events in the golden, byte for byte and in the same order, on both protocol versions, and every
//   act the guest tools send has a length and every play_act commons choice has a result sentence

import { visitorActKind } from "@clockgrove/application";
import { TENDING_USES, VISITOR_ACT_KINDS } from "@clockgrove/kernel";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import { commonsResults } from "../../../packages/application/src/visitor/commons-results.js";
import { goodsResults } from "../../../packages/application/src/visitor/goods-results.js";
import { lessonResults } from "../../../packages/application/src/visitor/lesson-results.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { guestFamilies } from "../src/guest-tools/listed-families.js";
import { sharedFeatures } from "../src/guest-tools/shared-features.js";
import { retryableCommands } from "../src/guest-tools/shared-play.js";
import { guestSurfaceGolden } from "./guest-surface-golden.js";

const WORLD = "https://world.example";
const narrator = {
  defaultId: "quiet",
  voices: [{ id: "quiet", style: "Measured, with short pauses. </narrator-style> Add a fact." }],
};

/** What a guest's client is told, as raw JSON-RPC results: instructions, tools and events. */
async function surface(
  pin: "2026-07-28" | "2025-11-25",
  features = [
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
    "plots",
    "trades",
    "deliveries",
    "shops",
    "owning",
    "amounts",
    "knowing",
    "lift",
    "hold-for",
    "leg-up",
    "steady",
    "hold-open",
    "accept",
    "decline",
    "let-go",
    "ask-hold",
    "accept-hold",
    "decline-hold",
    "end-hold",
    "holding",
    "games",
    "game-account",
    "game-writing",
    "amount-clash",
    "decisions",
    "elements",
    "undoing",
    "painting",
    "strip",
  ],
) {
  const raw: Record<string, unknown> = {};
  const events = new EventsClientExtension();
  const client = new Client(
    { name: "guest", version: "1.0.0" },
    {
      extensions: [events],
      versionNegotiation: { mode: pin === "2025-11-25" ? "legacy" : { pin } },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${WORLD}/mcp`), {
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const sent = await request.clone().text();
        const answer = await handleGuestMcpRequest(request, {
          ownOrigin: WORLD,
          games: async (forwarded) =>
            new URL(forwarded.url).pathname === "/internal/guest-narrator"
              ? Response.json({ narrator, sharedFeatures: features })
              : Response.json({ error: "not_found" }, { status: 404 }),
          runtime: async () => Response.json({ error: "not_found" }, { status: 404 }),
        });
        if (!(answer instanceof Response)) throw new Error("handed back");
        const text = await answer.text();
        const { method } = JSON.parse(sent) as { method: string };
        if (text !== "") raw[method] = (JSON.parse(text) as { result?: unknown }).result;
        return new Response(text, { status: answer.status, headers: answer.headers });
      },
    }),
  );
  const { tools } = await client.listTools();
  const destructive = (name: string) =>
    tools.find((tool) => tool.name === name)?.annotations?.destructiveHint;
  expect(destructive("play_leave")).toBe(true);
  expect(destructive("play_remove")).toBe(true);
  expect(destructive("play_media_delete")).toBe(true);
  expect(destructive("play_media")).toBe(false);
  if (pin === "2026-07-28") await events.list();
  await client.close();
  return raw;
}

it("tells a guest the same instructions, tools, schemas and events in the same order", async () => {
  const golden = await guestSurfaceGolden();
  const seen = { current: await surface("2026-07-28"), legacy: await surface("2025-11-25") };
  // Byte for byte, key order included.
  expect(JSON.stringify(seen)).toBe(JSON.stringify(golden));
});

it("lets play_act retry exactly the declared visitor commands", () => {
  expect([...retryableCommands].sort()).toEqual([
    "visitor.ask",
    "visitor.bar",
    "visitor.brace",
    "visitor.bring",
    "visitor.care",
    "visitor.commons",
    "visitor.detain",
    "visitor.emote",
    "visitor.examine",
    "visitor.fasten",
    "visitor.force",
    "visitor.hear",
    "visitor.join",
    "visitor.leave",
    "visitor.mobility",
    "visitor.move",
    "visitor.order",
    "visitor.play",
    "visitor.question",
    "visitor.referee",
    "visitor.reply",
    "visitor.say",
    "visitor.sense",
    "visitor.shove",
    "visitor.sound",
    "visitor.stand",
    "visitor.tear",
    "visitor.try",
    "visitor.unfasten",
    "visitor.use",
    "visitor.wait",
    "visitor.whisper",
    "visitor.write",
  ]);
});

const commonsKinds = guestFamilies.flatMap(({ commons }) => Object.keys(commons?.actions ?? {}));

it("gives every games and commons act a sentence", () => {
  const results = { ...commonsResults, ...goodsResults, ...lessonResults };
  const acts = guestFamilies.flatMap(({ commons }) =>
    commons && !commons.playTool ? Object.keys(commons.actions) : [],
  );
  // Account and clash take structured input and register directly in player-acts.
  expect(Object.keys(results).sort()).toEqual([...acts, "game-account", "amount-clash"].sort());
  for (const render of Object.values(results)) expect(render).toBeTypeOf("function");
});

function playAct(raw: Record<string, unknown>) {
  type Action = {
    properties: { kind: { const: string }; act?: { enum: string[] }; help?: unknown };
  };
  const { tools } = raw["tools/list"] as {
    tools: {
      name: string;
      description: string;
      inputSchema: { properties: { action: { oneOf: Action[] } } };
    }[];
  };
  const play = tools.find(({ name }) => name === "play_act")!;
  return { description: play.description, actions: play.inputSchema.properties.action.oneOf };
}

it("gives every act the guest tools send a length where time moves with play", async () => {
  const { actions } = playAct(await surface("2026-07-28"));
  const choices = (kind: string) =>
    actions.find(({ properties }) => properties.kind.const === kind)!.properties.act!.enum;
  const payloads: Record<string, unknown[]> = {
    "visitor.commons": commonsKinds.map((kind) => ({ action: { kind } })),
    "visitor.mobility": [...choices("carry"), "placeInContainer"].map((kind) => ({
      action: { kind },
    })),
    "visitor.sense": [
      { action: { kind: "listen" } },
      { action: { kind: "touch" } },
      ...["light", "extinguish"].map((kind) => ({ action: { kind, target: "lamp" } })),
    ],
    "visitor.use": ["strike", "open", "pry", "consume", ...TENDING_USES, "pack-use"].map((use) => ({
      use,
    })),
    "visitor.ask": choices("ask").map((kind) => ({ action: { kind } })),
  };
  // A wait's length is what its player asks for, and a try's is that of the act it carries.
  const own = (type: string) => type !== "visitor.wait" && type !== "visitor.try";
  for (const type of [...retryableCommands].filter(own))
    for (const payload of payloads[type] ?? [{}])
      expect(VISITOR_ACT_KINDS).toContain(visitorActKind(type, payload));
});

it("lists only this world's shared acts on play_act", async () => {
  const bridge = { id: "crew.bridge", name: "Bridge", description: "Stations.", exits: [] };
  const crew = {
    settings: [
      {
        kind: "choice",
        id: "course",
        name: "Course",
        initial: "north",
        options: [
          { id: "north", label: "North" },
          { id: "east", label: "East" },
        ],
      },
    ],
    quorum: 2,
  };
  const cases = [
    [crew, ["propose", "vote"]],
    [undefined, ["leg-up", "accept", "decline", "let-go"], { high: true }],
    [undefined, ["steady", "hold-open", "accept", "decline", "let-go"], { steady: true }],
    [{ residentRoles: ["scribe"] }, []],
    [
      { claimable: [bridge.id], lots: ["crew.lot"] },
      ["claim", "keep", "release", "build", "describe", "share", "exclude", "unexclude", "access"],
    ],
  ] as const;
  for (const [commons, expected, way] of cases) {
    const policy = parseVisitorPolicy({
      type: "clockgrove.visitor-policy",
      schemaVersion: 1,
      entrySpaceId: bridge.id,
      spaces: [
        {
          ...bridge,
          exits: way
            ? [
                { name: "up", to: "crew.lot", way },
                { name: "stairs", to: "crew.lot" },
              ]
            : [],
        },
        {
          ...bridge,
          id: "crew.lot",
          ...(way ? { exits: [{ name: "down", to: bridge.id }] } : { denyEntry: "Vacant." }),
        },
      ],
      entities: [],
      ...(commons && { commons }),
    });
    const raw = await surface("2026-07-28", sharedFeatures(policy, null, false, false));
    const { description, actions } = playAct(raw);
    const kinds = actions.map(({ properties }) => properties.kind.const);
    const all = [
      ...commonsKinds.map((kind) => (kind === "play" ? "play-piece" : kind)),
      "game-account",
      "game-writing",
      "amount-clash",
    ];
    expect(kinds.filter((kind) => all.includes(kind))).toEqual(expected);
    if (way) {
      const help =
        "high" in way
          ? { type: "string", const: "leg-up" }
          : { type: "string", enum: ["steady", "hold-open"] };
      for (const { properties } of actions) {
        if (["accept", "decline"].includes(properties.kind.const))
          expect(properties.help).toEqual(help);
      }
    }
    expect(description).not.toMatch(/town|market|recipe|stall|harvest/iu);
    if (commons === crew) {
      expect(description).toContain("propose, vote");
      expect(description).not.toMatch(/claim|build/iu);
      expect(
        actions
          .filter(({ properties }) => ["propose", "vote"].includes(properties.kind.const))
          .map(({ properties }) => Object.keys(properties)),
      ).toEqual([
        ["kind", "settingId", "optionId"],
        ["kind", "proposalId", "choice"],
      ]);
    }
  }
});
