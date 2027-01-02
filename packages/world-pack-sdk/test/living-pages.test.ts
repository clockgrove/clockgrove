// test-tier: 0
// test-seconds: 0.1
// test-claim: Living author pages cover the parser's declarations and give the accepted lesson name limit and game defaults.
import { readFileSync } from "node:fs";
import { gameOptions } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { ENTITY_FIELDS, EXIT_FIELDS, POLICY_KEYS, SPACE_FIELDS } from "../src/declaration-list.js";
import { parseVisitorPolicy } from "../src/index.js";

function page(name: string) {
  return readFileSync(new URL(`../docs/${name}.md`, import.meta.url), "utf8");
}

it("indexes each field where a living pack declares it", () => {
  const entries = page("visitors")
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .map((line) => line.split("|")[1])
    .join("\n");
  for (const field of [
    ...POLICY_KEYS,
    ...ENTITY_FIELDS.keys.map((key) => `entities[].${key}`),
    ...SPACE_FIELDS.keys.map((key) => `spaces[].${key}`),
    ...EXIT_FIELDS.keys.map((key) => `spaces[].exits[].${key}`),
  ])
    expect(entries, `Missing visitors.md entry for ${field}`).toContain(`\`${field}\``);
});

const gameEntries = page("visitor-policy/games").split(/^- /m);

function gameEntry(key: string) {
  const entry = gameEntries.find((bullet) => bullet.startsWith(`\`${key}\``));
  expect(entry, `Missing games.md entry for ${key}`).toBeDefined();
  return entry;
}

it("gives each game option an entry, including options on endings", () => {
  for (const option of gameOptions) {
    for (const key of [
      ...option.keys,
      ...(option.required ?? []),
      ...(option.ending ? [option.ending.key] : []),
    ])
      gameEntry(key);
  }
});

it("documents omission and limits on the living object and people pages", () => {
  const objects = page("visitor-policy/objects");
  const people = page("visitor-policy/people");
  for (const [text, field, bound] of [
    [objects, "fastenings", "at most 64 characters"],
    [objects, "structure", "1 to 64 parts"],
    [people, "knowHow", "1 to 16 lessons"],
    [people, "tiredness", "1 to 8 acts"],
  ] as const) {
    const entry = text.split(/^## /m).find((section) => section.includes(`Omit \`${field}\``));
    expect(entry, field).toContain(bound);
  }
});

const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  livingOnly: true,
  entrySpaceId: "gate",
  spaces: [{ id: "gate", name: "Gate", description: "A stone arch.", exits: [] }],
  entities: [{ id: "lock", name: "Lock", description: "An iron lock." }],
};

it("accepts the documented longest lesson name and refuses one more character", () => {
  const read = (name: string) =>
    parseVisitorPolicy({
      ...policy,
      knowHow: [{ id: "pick", name, opens: [{ use: "open", targetId: "lock" }] }],
    });
  expect(page("visitor-policy/people")).toMatch(/a `name` of at most 120\s+characters/);
  expect(read("a".repeat(120)).knowHow?.[0]?.name).toBe("a".repeat(120));
  expect(() => read("a".repeat(121))).toThrow(
    expect.objectContaining({ code: "INVALID_POLICY", path: "visitorPolicy.knowHow[0].name" }),
  );
});

it("applies the documented defaults when a living game omits its optional rules", () => {
  const parsed = parseVisitorPolicy({
    ...policy,
    games: [
      {
        id: "escape",
        name: "Escape",
        about: "Open the gate.",
        players: { min: 1, max: 2 },
        start: { on: "players" },
        endings: [
          {
            id: "out",
            name: "Out",
            how: "Open the lock.",
            says: "You are free.",
            when: { is: "thing-state", thing: "lock", state: "opened" },
            result: "win",
          },
        ],
      },
    ],
  });
  expect(gameEntry("givingUp")).toMatch(/By default.*`loss`.*`neither`/);
  expect(gameEntry("agreeing")).toMatch(/By default.*`neither`/);
  const game = parsed.games?.[0];
  expect(game).toMatchObject({
    atOnce: 1,
    givingUp: { result: "loss", others: "neither" },
    agreeing: { result: "neither", others: "neither" },
  });
  for (const [key, omission] of [
    ["turns", "play without turns"],
    ["sides", "individual play"],
    ["starts", "no individual assignments"],
    ["actRules", "no extra restrictions"],
  ] as const) {
    expect(gameEntry(key)?.replace(/\s+/g, " ")).toContain("Omit it for " + omission);
    expect(game).not.toHaveProperty(key);
  }
  for (const key of ["fastenings", "structure", "knowHow", "tiredness"])
    expect(parsed).not.toHaveProperty(key);
});
