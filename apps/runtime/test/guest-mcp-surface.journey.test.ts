// test-tier: 0
// test-seconds: 0.5
// test-claim: A guest's MCP client is told the instructions, tools, schemas, descriptions and
//   events main told it, byte for byte and in the same order, on both protocol versions, and every
//   act the shared tools send has a length

import { visitorActKind } from "@clockgrove/application";
import { TENDING_USES, VISITOR_ACT_KINDS } from "@clockgrove/kernel";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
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
    "access",
    "make",
    "name",
    "propose",
    "vote",
    "plots",
    "trades",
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
  // Byte for byte, key order included: the golden is what main served.
  expect(JSON.stringify(seen)).toBe(JSON.stringify(golden));
});

it("lets shared_retry resend exactly the commands the shared tools declare", () => {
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

it("gives every act the shared tools send a length where time moves with play", async () => {
  const { tools } = (await surface("2026-07-28"))["tools/list"] as {
    tools: { name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }[];
  };
  const choices = (tool: string, field: string) =>
    tools.find(({ name }) => name === tool)!.inputSchema.properties[field]!.enum!;
  const payloads: Record<string, unknown[]> = {
    "visitor.commons": choices("shared_commons", "kind").map((kind) => ({ action: { kind } })),
    "visitor.mobility": [...choices("shared_carry", "act"), "placeInContainer"].map((kind) => ({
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
    "visitor.ask": choices("shared_ask", "act").map((kind) => ({ action: { kind } })),
  };
  // A wait's length is what its player asks for, and a try's is that of the act it carries.
  const own = (type: string) => type !== "visitor.wait" && type !== "visitor.try";
  for (const type of [...retryableCommands].filter(own))
    for (const payload of payloads[type] ?? [{}])
      expect(VISITOR_ACT_KINDS).toContain(visitorActKind(type, payload));
});

it("lists only this world's shared acts on both play tools", async () => {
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
      ["claim", "keep", "release", "build", "describe", "share", "access"],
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
    const { tools } = raw["tools/list"] as {
      tools: {
        name: string;
        description: string;
        inputSchema: {
          properties: Record<
            string,
            {
              enum?: string[];
              oneOf?: { properties: { kind: { const: string }; help?: unknown } }[];
            }
          >;
        };
      }[];
    };
    const shared = tools.find(({ name }) => name === "shared_commons");
    expect(shared?.inputSchema.properties.kind?.enum ?? []).toEqual(expected);
    const play = tools.find(({ name }) => name === "play_act")!;
    const kinds = play.inputSchema.properties.action!.oneOf!.map(
      ({ properties }) => properties.kind.const,
    );
    if (way) {
      const help =
        "high" in way
          ? { type: "string", const: "leg-up" }
          : { type: "string", enum: ["steady", "hold-open"] };
      expect(shared?.inputSchema.properties.help).toEqual(help);
      for (const { properties } of play.inputSchema.properties.action!.oneOf!) {
        if (["accept", "decline"].includes(properties.kind.const))
          expect(properties.help).toEqual(help);
      }
    }
    const all = [
      "claim",
      "keep",
      "release",
      "build",
      "describe",
      "share",
      "access",
      "make",
      "name",
      "propose",
      "vote",
      "plot-claim",
      "stall-buy",
      "trade-accept",
      "game-start",
      "game-account",
      "game-writing",
      "amount-clash",
      "lift",
      "leg-up",
      "steady",
      "hold-open",
      "accept",
      "decline",
      "let-go",
      "hold-for",
      "ask-hold",
      "teach",
      "own-claim",
      "encounter",
      "lay",
      "pour",
      "amount-divide",
    ];
    expect(kinds.filter((kind) => all.includes(kind))).toEqual(expected);
    for (const tool of [shared, play]) {
      if (!tool) continue;
      expect(tool.description).not.toMatch(/town|market|recipe|stall|harvest/iu);
      if (commons === crew) {
        expect(tool.description).toContain("propose, vote");
        expect(tool.description).not.toMatch(/claim|build/iu);
        expect(Object.keys(shared!.inputSchema.properties)).toEqual([
          "token",
          "kind",
          "settingId",
          "optionId",
          "proposalId",
          "choice",
          "ticket",
        ]);
      }
    }
  }
});
