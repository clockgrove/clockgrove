// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A pack author can distinguish independent clues from a giveaway, a lie and a missing route, even under a search limit.
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { invoke, REPO_ROOT, temporaryDirectory } from "./helpers.js";

const fact = (id: string) => ({
  id,
  claims: [
    { id, heard: [id], says: id, true: true },
    { id: "no-" + id, heard: ["absent " + id], says: "No " + id },
  ],
});
const line = (...claims: string[]) => ({ claims, says: claims.join(", ") || "No comment." });
const master = "beacon.master",
  pilot = "beacon.pilot";

it("audits fair and unfair accounts without a model", async ({ onTestFinished }) => {
  const scratch = await temporaryDirectory();
  onTestFinished(scratch.dispose);
  const pack = join(scratch.path, "pack"),
    evidence = join(scratch.path, "evidence.json");
  await cp(join(REPO_ROOT, "worlds/fixture"), pack, { recursive: true });
  const manifest = join(pack, "manifest.json");
  const data = JSON.parse(await readFile(manifest, "utf8"));
  async function policy(name: string, fields: object) {
    const path = "policies/" + name + ".json";
    const file = join(pack, "resources", path);
    const doc = JSON.parse(await readFile(file, "utf8"));
    Object.assign(doc.policy ?? doc, fields);
    const bytes = Buffer.from(JSON.stringify(doc));
    await writeFile(file, bytes);
    data.policies.find((entry: { path: string }) => entry.path === path).sha256 = sha256Hex(bytes);
    await writeFile(manifest, JSON.stringify(data));
  }
  await policy("visitors", {
    notebook: true,
    games: [
      {
        id: "landing",
        name: "Landing",
        about: "Reconstruct the landing.",
        players: { min: 1, max: 2 },
        start: { on: "world" },
        question: [
          { ask: "Who arrived?", event: "joined", answer: "person" },
          { ask: "Where?", event: "joined", answer: "place" },
          { ask: "Who moved?", event: "moved", answer: "person" },
          { ask: "Where did they go?", event: "moved", answer: "place" },
        ],
        endings: [
          {
            id: "told",
            name: "Told",
            how: "Explain.",
            says: "It holds.",
            result: "win",
            when: { is: "account-held" },
          },
        ],
      },
    ],
  });
  const audit = async (unfair: boolean, ...extra: string[]) => {
    const closed = line();
    await policy("behavior", {
      stances: {
        schemaVersion: 1,
        subjects: [
          { id: "boat", asked: ["The boat"], facts: [fact("red"), fact("sail"), fact("name")] },
          { id: "port", asked: ["The port"], facts: [fact("pier"), fact("boots")] },
        ],
        characters: [
          {
            actorId: master,
            believes: ["red", "name", "pier", "boots"],
            subjects: [
              {
                subject: "boat",
                stance: "tell",
                tell: unfair ? line("red", "name") : line("red"),
                closed,
              },
              unfair
                ? {
                    subject: "port",
                    stance: "lie",
                    claim: "no-pier",
                    line: line("no-pier"),
                    ends: { heard: "any" },
                    tell: line(),
                    closed,
                  }
                : { subject: "port", stance: "tell", tell: line("pier", "boots"), closed },
            ],
          },
          { actorId: pilot, believes: ["sail"], subjects: [] },
        ],
      },
    });
    await writeFile(
      evidence,
      JSON.stringify({
        game: "landing",
        goals: ["arrival", "place", "walker", "destination"],
        traces: ["log", "print"],
        rules: [
          ["arrival", "boat-id", "log"],
          ["boat-id", "red", "sail"],
          ["arrival", "red", "print"],
          ["arrival", "boat-id", "log", "print"],
          ["arrival", "arrival"],
          ["place", "pier", "log"],
          ["place", "no-pier"],
          ["walker", "boots", "print"],
          ["arrival", "red", "name"],
          ["destination", "sail", "name"],
          ["destination", "sail", "log"],
        ],
      }),
    );
    const { envelope } = await invoke([
      "pack",
      "knowledge",
      "--pack",
      pack,
      "--evidence",
      evidence,
      ...extra,
    ]);
    expect(envelope.refusal).toBeNull();
    return envelope.result;
  };
  expect(await audit(false)).toMatchObject({
    complete: true,
    claims: [
      {
        status: "supported",
        singles: [],
        supports: [
          { statements: ["red"], traces: ["print"] },
          { statements: ["red", "sail"], traces: ["log"] },
        ],
      },
      { status: "supported", singles: [], supports: [{ statements: ["pier"], traces: ["log"] }] },
      {
        status: "supported",
        singles: [],
        supports: [{ statements: ["boots"], traces: ["print"] }],
      },
      { status: "supported", singles: [], supports: [{ statements: ["sail"], traces: ["log"] }] },
    ],
  });
  const unfair = await audit(true);
  expect(unfair).toMatchObject({
    complete: true,
    claims: [
      { status: "supported", singles: expect.arrayContaining([{ actorId: master, probe: 0 }]) },
      { status: "lie-only", supports: [] },
      { status: "unreachable", supports: [] },
      {
        status: "supported",
        singles: [],
        supports: [
          { statements: ["name", "sail"], traces: [] },
          { statements: ["sail"], traces: ["log"] },
        ],
      },
    ],
    probes: expect.arrayContaining([
      expect.objectContaining({
        words: "The boat?",
        settles: [0, 3],
        replies: [
          expect.objectContaining({ actorId: master, lines: ["red, name"], settles: [0] }),
          expect.objectContaining({ actorId: pilot, settles: [] }),
        ],
      }),
      expect.objectContaining({
        words: "The port?",
        settles: [],
        replies: [
          expect.objectContaining({ actorId: master, lies: ["no-pier"] }),
          expect.objectContaining({ actorId: pilot, statements: [] }),
        ],
      }),
    ]),
  });
  expect(await audit(true, "--max-steps", "1")).toMatchObject({
    complete: false,
    checked: 1,
    stoppedAt: "replies",
    claims: [
      { status: "unknown" },
      { status: "unknown" },
      { status: "unknown" },
      { status: "unknown" },
    ],
    probes: [{ complete: false, replies: [{ actorId: master }] }],
  });
  // Two questions and ten guesses for two characters leave one step to start a proof.
  expect(await audit(false, "--max-steps", "25")).toMatchObject({
    complete: false,
    checked: 25,
    stoppedAt: "deductions",
    claims: [
      { status: "unknown" },
      { status: "unknown" },
      { status: "unknown" },
      { status: "unknown" },
    ],
  });
});
