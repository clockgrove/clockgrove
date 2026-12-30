// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 3
// test-claim: Living winnability explains alternative walks, seals, fair results, losses, optional scores, setbacks, individual traps, temporary holds and bounds.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";

it("explains living paths and their consequences", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-report-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected flat steps");
  });
  async function run(options: Record<string, string> = {}) {
    const reply = await commands
      .get("pack winnability")!
      .run({ "--pack": cwd, "--game": "race", ...options });
    return JSON.parse(JSON.stringify(reply));
  }
  const hall = "beacon.hall",
    gallery = "beacon.gallery",
    tower = "beacon.tower",
    hammer = "beacon.hammer";
  const at = (space: string) => ({ is: "player-in", space });
  const north = { player: 1, kind: "move", exit: "north" };
  const goal = { id: "home", name: "Home", how: "Walk home.", says: "Safe.", result: "win" };
  async function pack(
    mode:
      | "lock"
      | "sealed"
      | "skill"
      | "friends"
      | "tired"
      | "trap"
      | "missing"
      | "danger"
      | "loop"
      | "word"
      | "note"
      | "shared-note"
      | "hidden"
      | "lucky",
  ) {
    const note = mode === "note" || mode === "shared-note";
    const word = note || mode === "word" || mode === "hidden";
    const lock = word || mode === "lock" || mode === "sealed";
    const seats = mode === "shared-note" ? 3 : mode === "friends" ? 2 : 1;
    const danger = mode === "danger";
    const source = await privateLighthouseSource();
    if (note)
      source.manifest.facts = [
        { subject: hammer, fact: "writing", status: "confirmed", value: "Say Mariner." },
      ];
    for (const { path } of source.manifest.cognitiveSeeds) delete source.resources[path];
    source.manifest.cognitiveSeeds = [];
    for (const path of danger ? [] : ["policies/behavior.json", "archetypes/keeper.json"]) {
      const data = decodeResource(source.resources[path]!, path) as Json;
      if (data.policy) {
        delete data.policy.environment;
        delete data.policy.utility;
        delete data.policy.wellbeing;
        data.policy.hungerPerInterval = 0;
      } else data.traits = [];
      source.resources[path] = encodeResource(data);
      [...source.manifest.policies, ...source.manifest.archetypes].find(
        (a: Json) => a.path === path,
      ).sha256 = await sha256Hex(source.resources[path]);
    }
    const target = danger ? "beacon.store" : mode === "loop" ? tower : gallery;
    await writePack(
      cwd,
      await editVisitorPolicy(source, (p) => ({
        ...p,
        livingOnly: true,
        maximumPlayers: seats,
        ...(mode === "tired" && {
          tiredness: { limit: 1, restMs: 60000 },
          actLengths: { pickup: 1000 },
        }),
        ...(mode === "shared-note" && {
          knowHow: [{ id: "note", name: "the inscription", opens: [], writingIn: hammer }],
        }),
        spaces: p.spaces.map(({ denyEntry: _, ...s }) => ({
          ...s,
          ...(mode === "word" && s.id === hall && { description: "The sign says Mariner." }),
          exits: s.exits
            .filter((e) =>
              [
                "north",
                ...(danger
                  ? ["down"]
                  : mode === "loop"
                    ? ["south", "up"]
                    : mode === "trap" || mode === "friends"
                      ? ["east"]
                      : []),
              ].includes(e.name),
            )
            .map((e) => (e.name === "down" ? { ...e, to: "beacon.store" } : e)),
        })),
        mobility: {
          ...p.mobility,
          acceptsGifts: [],
          archetypes: p.mobility!.archetypes.map((a) => ({
            ...a,
            mobility:
              ((lock && !word) || mode === "tired") && a.id === "beacon.hammer-kind"
                ? "world"
                : "anchored",
          })),
        },
        ...(lock && {
          fastenings: [
            {
              id: "gate",
              kind: "lock",
              on: { spaceId: hall, exit: "north" },
              ...(word ? { word: "Mariner" } : { keyId: hammer }),
              ...(mode === "sealed" && { sealed: true }),
              withstands: 1,
            },
          ],
        }),
        ...(danger && {
          game: { harm: true },
          actLengths: { care: 1, move: 1000 },
          playerNeeds: {
            dangers: [hall, gallery].map((spaceId) => ({
              spaceId,
              warnings: [{ afterMs: 0, text: "Smoke." }],
              fatalAfterMs: 500,
            })),
            setback: { wakeSpaceId: tower, drop: "all", healthCost: 100, extinguish: true },
          },
        }),
        games: [
          {
            id: "race",
            name: "Race",
            about: "Go home.",
            players: { min: seats, max: seats },
            start: { on: "players" },
            ...(!danger && {
              score: {
                name: "Score",
                points: [
                  {
                    id: "charts",
                    worth: 1,
                    when:
                      mode === "lucky"
                        ? { is: "tried", test: "climb", result: "good" }
                        : at(target),
                  },
                  ...(mode === "lucky" ? [{ id: "summit", worth: 1, when: at(tower) }] : []),
                  ...(mode === "trap" ? [{ id: "arrival", worth: 1, when: at(hall) }] : []),
                  ...(mode === "missing"
                    ? [{ id: "optional", worth: 1, when: { is: "player-holds", thing: hammer } }]
                    : []),
                ],
              },
            }),
            ...((mode === "skill" || mode === "lucky") && {
              tests: [
                {
                  ...swingTest,
                  poor: { happens: true, words: "Barely." },
                  id: "climb",
                  act: { kind: "moved", spaceId: gallery },
                },
              ],
            }),
            endings: [
              { ...goal, when: mode === "lucky" ? { is: "score", atLeast: 1 } : at(target) },
              ...(mode === "trap"
                ? [{ ...goal, id: "lost", result: "loss", when: at("beacon.store") }]
                : []),
            ],
          },
        ],
      })),
    );
  }
  await pack("lock");
  const opened = await run();
  const ways = [
    {
      written: true,
      turns: 3,
      ways: [
        {
          past: "gate",
          by: "key",
          with: hammer,
          written: true,
          words: expect.stringContaining("Hammer"),
        },
      ],
    },
    {
      written: false,
      turns: 2,
      ways: [
        { past: "gate", by: "force", written: false, words: expect.stringContaining("force") },
      ],
    },
  ];
  expect(opened).toMatchObject({
    status: "ok",
    result: {
      routes: {
        goals: [
          { goal: "charts", routes: ways },
          { goal: "home", routes: ways },
        ],
        win: ways,
      },
    },
  });
  await pack("sealed");
  expect((await run()).result.routes).toMatchObject({
    win: [ways[0]],
    sealedRoutes: [
      { goal: "charts", sealedBy: ["gate"], route: ways[1] },
      { goal: "home", sealedBy: ["gate"], route: ways[1] },
    ],
  });
  await pack("word");
  expect((await run()).result.routes.win).toContainEqual(
    expect.objectContaining({ ways: [expect.objectContaining({ by: "word" })] }),
  );
  await pack("hidden");
  expect((await run()).result.routes.win).toMatchObject([ways[1]]);
  await pack("note");
  const read = { player: 1, kind: "offer", act: { kind: "read", objectId: hammer } };
  const look = {
    player: 1,
    kind: "offer",
    act: { kind: "examine", target: hammer, sense: "look" },
  };
  const say = { player: 1, kind: "offer", act: { kind: "say", text: "Mariner" } };
  const written = (await run()).result.routes.win[0];
  expect(written).toMatchObject({ turns: 3, ways: [{ past: "gate", by: "word" }] });
  expect(written.walkthrough).toEqual([look, say, north]);
  const replay = (...steps: object[]) => run({ "--steps": JSON.stringify(steps) });
  expect(await replay(look, say, north)).toMatchObject({ status: "ok" });
  await pack("shared-note");
  expect(await replay(read, say, north)).toMatchObject({ status: "ok" });
  const repeat = { ...say, player: 2 };
  expect(await replay(read, repeat, north)).toMatchObject({
    status: "failed",
    refusal: { code: "STEP_FAILED" },
  });
  expect(await replay(read, say, repeat, north)).toMatchObject({ status: "ok" });
  const whisper = { ...say, act: { kind: "whisper", to: "guest-2", text: "Mariner" } };
  expect(await replay(read, whisper, repeat, north)).toMatchObject({ status: "ok" });
  expect(await replay(read, whisper, { ...say, player: 3 }, north)).toMatchObject({
    status: "failed",
    refusal: { code: "STEP_FAILED" },
    result: { index: 2 },
  });
  await pack("lucky");
  expect(await run()).toMatchObject({
    status: "failed",
    result: {
      walkthrough: [{ ...north, result: "good" }],
      ordinary: { canWin: false, walkthrough: null },
    },
  });
  await pack("skill");
  const ordinary = (await run()).result.ordinary;
  expect(ordinary).toEqual({ canWin: true, walkthrough: [north] });
  expect(await run({ "--steps": JSON.stringify(ordinary.walkthrough) })).toMatchObject({
    status: "ok",
  });
  await pack("trap");
  const trapped = (await run()).result;
  expect(trapped.routes.goals[1]).toMatchObject({ goal: "arrival", start: true });
  expect(trapped.deadEnds).toMatchObject([
    {
      spaceId: hall,
      walkthrough: [{ ...north, exit: "east" }],
      people: [{ personaId: "guest-1", spaceId: "beacon.store", holding: [] }],
      things: expect.arrayContaining([
        expect.objectContaining({ objectId: hammer, spaceId: hall }),
      ]),
      lasting: ["guest-1 in beacon.hall"],
      lost: [
        { kind: "point", goal: "charts" },
        { kind: "win", goal: "home" },
      ],
    },
  ]);
  await pack("friends");
  const friends = (await run()).result;
  const east = { ...north, exit: "east" };
  expect(friends.playerTraps).toContainEqual(
    expect.objectContaining({
      player: 1,
      persona: "guest-1",
      step: east,
      friends: [2],
      lostWin: true,
      confined: true,
      walkthrough: [east],
      removed: ["guest-1 in beacon.hall"],
      added: ["guest-1 in beacon.store"],
      lasting: "rest of game",
    }),
  );
  const store = friends.routes.edges.find(
    (e: { from: number; step: { player: number; exit: string } }) =>
      e.from === 0 && e.step.player === 1 && e.step.exit === "east",
  ).to;
  expect(friends.routes.edges).toContainEqual(
    expect.objectContaining({ from: store, step: { ...north, player: 2 } }),
  );
  expect((await run({ "--max-positions": "2" })).result).not.toHaveProperty("playerTraps");
  await pack("tired");
  const tired = (await run({ "--max-positions": "10" })).result;
  expect(tired.holds).toContainEqual(
    expect.objectContaining({
      player: 1,
      kind: "work",
      durationMs: "59000",
      step: { player: 1, kind: "pickup", objectId: hammer },
    }),
  );

  await pack("missing");
  expect(await run()).toMatchObject({
    status: "failed",
    refusal: { code: "UNREACHABLE" },
    result: {
      walkthrough: [north],
      missingPoints: [{ goal: "optional", requires: { is: "player-holds", thing: hammer } }],
    },
  });
  await pack("danger");
  expect((await run({ "--max-positions": "5" })).result).toMatchObject({
    fatalByAct: { move: 1, wait: 1 },
    setbackPositions: 1,
  });
  await pack("loop");
  expect(await run()).toMatchObject({ status: "ok", result: { positions: 3 } });
  expect(await run({ "--max-positions": "2" })).toMatchObject({
    refusal: { code: "INCOMPLETE" },
    result: { incomplete: "positions", routes: { complete: false } },
  });
});
