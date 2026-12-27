import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { decodeResource, parseVisitorPolicy } from "../src/index.js";

const hall = { id: "pier.hall", name: "Hall", description: "A draughty pier hall.", exits: [] };
const print = { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 };

function policy(extra: object = {}) {
  return {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: hall.id,
    spaces: [hall],
    entities: [],
    ...extra,
  };
}

function refusal(bringing: unknown) {
  try {
    parseVisitorPolicy(policy({ bringing }));
  } catch (error) {
    const { code, path, message } = error as { code: string; path: string; message: string };
    return { code, path, message };
  }
  return { code: "accepted", path: "", message: "" };
}

it("parses the documented declaration exactly", () => {
  const doc = readFileSync(new URL("../docs/visitor-policy/bringing.md", import.meta.url), "utf8");
  const fence = [...doc.matchAll(/```json\n([\s\S]*?)```/gu)]
    .map((match) => match[1] ?? "")
    .find((body) => body.includes('"bringing"'));
  expect(parseVisitorPolicy(policy(JSON.parse(fence ?? "null"))).bringing).toEqual({
    level: "full",
    search: "world",
    photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
    recording: { becomes: "a cassette", needsPlayer: true, perVisitor: 1, worldTotal: 12 },
    filters: { violence: true, hate: true, badLanguage: ["blast", "drat"] },
  });
});

it("leaves a pack that says nothing about bringing as it was", () => {
  const parsed = parseVisitorPolicy(policy());
  expect("bringing" in parsed).toBe(false);
  expect(parsed).toEqual(policy());
});

it("defaults search to the room and every filter to off", () => {
  const parsed = parseVisitorPolicy(policy({ bringing: { level: "words", photograph: print } }));
  expect(parsed.bringing).toEqual({
    level: "words",
    search: "room",
    photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
    filters: { violence: false, hate: false, badLanguage: null },
  });
  expect(Object.isFrozen(parsed.bringing?.photograph)).toBe(true);
});

it("refuses wrong or contradictory settings at the field", () => {
  const at = "visitorPolicy.bringing";
  const full = { level: "full", photograph: print };
  for (const [bringing, path, words] of [
    [{ photograph: print }, `${at}.level`, "missing"],
    [{ ...full, level: "maybe" }, `${at}.level`, "off, words, full"],
    [{ ...full, search: "galaxy" }, `${at}.search`, "room, world"],
    [{ level: "off", photograph: print }, `${at}.level`, "off brings nothing"],
    [{ level: "off", filters: { violence: true } }, `${at}.filters`, "off brings nothing"],
    [{ level: "full" }, at, "expected photograph or recording at level full"],
    [
      { ...full, photograph: { ...print, needsPlayer: true } },
      `${at}.photograph.needsPlayer`,
      "not allowed on a photograph",
    ],
    [
      { ...full, photograph: { ...print, perVisitor: 0 } },
      `${at}.photograph.perVisitor`,
      "positive",
    ],
    [
      { ...full, photograph: { ...print, perVisitor: 41 } },
      `${at}.photograph.perVisitor`,
      "at most worldTotal",
    ],
    [{ ...full, photograph: { ...print, becomes: " " } }, `${at}.photograph.becomes`, "nonempty"],
    [
      { ...full, photograph: { ...print, becomes: "x".repeat(81) } },
      `${at}.photograph.becomes`,
      "at most 80",
    ],
    [
      { ...full, filters: { sexual_minors: false } },
      `${at}.filters.sexual_minors`,
      "sexual_minors, personal_details always run",
    ],
    [
      { ...full, filters: { badLanguage: { words: [] } } },
      `${at}.filters.badLanguage.words`,
      "at least one",
    ],
    [
      { ...full, filters: { badLanguage: { words: ["Drat", "drat"] } } },
      `${at}.filters.badLanguage.words[1]`,
      "duplicate",
    ],
    [
      // 187 words of eight letters take 2,058 bytes as JSON, past the ticket's room for them.
      {
        ...full,
        filters: {
          badLanguage: {
            words: Array.from({ length: 187 }, (_, i) => `w${String(i).padStart(7, "0")}`),
          },
        },
      },
      `${at}.filters.badLanguage.words`,
      "at most 2048 bytes",
    ],
    [{ ...full, filters: { hate: "yes" } }, `${at}.filters.hate`, "boolean"],
  ] as const) {
    const refused = refusal(bringing);
    expect({ code: refused.code, path: refused.path }).toEqual({ code: "INVALID_POLICY", path });
    expect(refused.message).toContain(words);
  }
});

it("names the field of a count in the pack file that is not a whole number", () => {
  const recording = { becomes: "a cassette", needsPlayer: true, perVisitor: 1.5, worldTotal: 12 };
  const file = JSON.stringify(policy({ bringing: { level: "full", recording } }));
  let refused: unknown;
  try {
    decodeResource(new TextEncoder().encode(file), "manifest.policies[5]");
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({
    code: "MALFORMED_RESOURCE",
    path: "manifest.policies[5]#bringing.recording.perVisitor",
  });
});
