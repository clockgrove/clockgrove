// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 6
// test-claim: Living play branches at a draw and a resident reply and follows confirmed death through recovery or final loss.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ROUTINE_REPERTOIRE_KINDS } from "../../domain/src/index.js";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";

it("checks seeded starts, resident replies and confirmed death through living commands", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-branches-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected flat steps");
  });
  const run = async (command: string, option?: string, value?: string) => {
    const reply = await commands
      .get("pack " + command)!
      .run({ "--pack": cwd, "--game": "race", ...(option && value && { [option]: value }) });
    return JSON.parse(JSON.stringify(reply));
  };
  const hall = "beacon.hall",
    gallery = "beacon.gallery",
    tower = "beacon.tower";
  const at = (space: string) => ({ is: "player-in", space });
  const goal = { id: "home", name: "Home", how: "Reach home.", says: "Safe.", result: "win" };
  const hammer = "beacon.hammer";
  async function pack(mode: "draw" | "resident" | "final" | "setback") {
    const danger = mode === "final" || mode === "setback";
    await writePack(
      cwd,
      await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
        ...policy,
        livingOnly: true,
        maximumPlayers: 2,
        spaces: policy.spaces.map(({ denyEntry: _, ...s }) => ({
          ...s,
          exits: s.exits
            .filter((e) => danger && ["north", "down"].includes(e.name))
            .map((e) => (e.name === "down" ? { ...e, to: "beacon.store" } : e)),
        })),
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility!.archetypes.map((a) =>
            mode === "resident" && ["beacon.hammer-kind", "beacon.chair-kind"].includes(a.id)
              ? a
              : { ...a, mobility: "anchored" },
          ),
        },
        ...(danger && {
          game: { harm: true },
          actLengths: { care: 1, move: 1000 },
          playerNeeds: {
            dangers: [hall, gallery].map((spaceId) => ({
              spaceId,
              warnings: [{ afterMs: 0, text: "Smoke." }],
              fatalAfterMs: 500,
            })),
            ...(mode === "setback" && {
              setback: { wakeSpaceId: tower, drop: "all", healthCost: 100, extinguish: true },
            }),
          },
        }),
        games: [
          {
            id: "race",
            name: "Race",
            about: "Get home.",
            start: { on: "players" },
            players: { min: mode === "resident" ? 2 : 1, max: danger ? 1 : 2 },
            ...(mode === "draw" && {
              starts: {
                allocation: { by: "seeded", stream: "weather" },
                initial: [
                  { id: "one", place: hall },
                  { id: "two", place: gallery },
                ],
                late: { refuse: "Full." },
              },
            }),
            ...(mode === "resident" && {
              turns: {
                acts: ["take"],
                pieces: [hammer, "beacon.chair"],
                leaveOnExit: false,
                characters: [
                  {
                    actorId: "beacon.master",
                    // Replay outcome zero takes the winning piece, leaving the chair as the other reply.
                    moves: [
                      {
                        type: "visitor.mobility",
                        payload: { action: { kind: "pickup", objectId: hammer } },
                      },
                    ],
                    model: { alias: "choose", maxCostMicrousd: 1 },
                  },
                ],
                phases: [{ id: "take", rule: "ordered", end: { count: 1 } }],
              },
            }),
            endings:
              mode === "draw"
                ? [
                    { ...goal, when: at(gallery) },
                    { ...goal, id: "lost", result: "loss", when: at(hall) },
                  ]
                : [
                    {
                      ...goal,
                      when: danger ? at("beacon.store") : { is: "player-holds", thing: hammer },
                    },
                  ],
          },
        ],
      })),
    );
  }
  await pack("draw");
  const draw = await run("winnability");
  expect(draw).toMatchObject({ result: { complete: true, forcedWin: false, positions: 3 } });
  expect(draw.result.routes.edges.map((e: { step: unknown }) => e.step)).toEqual(
    [0, 1].map((n) => ({ kind: "setup", player: 1, outcomes: [n] })),
  );
  const replay = (steps: unknown) => run("walkthrough", "--steps", JSON.stringify(steps));
  expect(await replay(draw.result.walkthrough)).toMatchObject({
    status: "ok",
    result: { ending: "home" },
  });
  expect(await replay([{ kind: "setup", player: 1, outcomes: [2] }])).toMatchObject({
    refusal: { code: "INVALID_STEP" },
  });
  expect(await replay(draw.result.loss)).toMatchObject({ result: { ending: "lost" } });
  expect(await run("winnability", "--max-positions", "2")).toMatchObject({
    result: { complete: false, forcedWin: null },
  });
  await pack("resident");
  const resident = await run("winnability", "--max-positions", "12");
  expect(resident).toMatchObject({ result: { routes: expect.anything() } });
  const pass = { kind: "game-pass", player: 1 };
  expect(
    resident.result.routes.edges
      .filter(
        (e: { from: number; step: { kind: string } }) =>
          e.from === 0 && e.step.kind === "game-pass",
      )
      .map((e: { step: unknown }) => e.step),
  ).toEqual([0, 1].map((n) => ({ ...pass, outcomes: [n] })));
  expect(resident.result.forcedWin).toBe(true);
  expect(resident.result.walkthrough).toEqual([{ player: 1, kind: "pickup", objectId: hammer }]);
  expect(await replay([{ ...pass, outcomes: [0] }])).toMatchObject({
    refusal: { code: "NOT_WON" },
    result: { ending: "home" },
  });
  expect(await replay([{ ...pass, outcomes: [1] }, ...resident.result.walkthrough])).toMatchObject({
    status: "ok",
  });
  await pack("setback");
  const back = await run("winnability", "--max-positions", "20");
  const route = [
    { player: 1, kind: "move", exit: "north" },
    { player: 1, kind: "fatal" },
    { player: 1, kind: "move", exit: "down" },
  ];
  expect(back).toMatchObject({ result: { routes: expect.anything() } });
  expect(back.result.walkthrough).toEqual(route);
  expect(back.result.routes.edges[0].fatalFor).toEqual([1]);
  expect(back.result.routes.edges[1]).toMatchObject({
    step: { player: 1, kind: "offer", act: { kind: "wait", minutes: 1 } },
    fatalFor: [1],
  });
  expect(back.result.deaths).toContainEqual({
    edge: 2,
    death: "setback",
    canWin: true,
    forcedWin: true,
  });
  expect(await replay(route)).toMatchObject({ status: "ok", result: { ending: "home" } });
  const cutoff = await run("winnability", "--max-positions", "4");
  expect(cutoff.result.deaths).toContainEqual({
    edge: 2,
    death: "setback",
    canWin: null,
    forcedWin: null,
  });
  await pack("final");
  const final = await run("winnability", "--max-positions", "20");
  expect(final.result.deaths).toContainEqual({ edge: 2, death: "final" });
  expect(final.result.walkthrough).toBeNull();

  // The same decision is scored in a trial and again as it commits.
  const source = await privateLighthouseSource();
  const path = "policies/behavior.json";
  const behavior = decodeResource(source.resources[path]!, path) as Json;
  const streams = source.manifest.randomStreams;
  streams.push({ ...streams[0], name: "delay", seed: "delay-seed" });
  behavior.policy.utility.repertoire = {
    schemaVersion: 1,
    choiceStream: "weather",
    timingStream: "delay",
    timingJitterMs: 1n,
    routines: ROUTINE_REPERTOIRE_KINDS.map((kind) => ({ kind, weight: 1, durationMs: 60000n })),
  };
  source.resources[path] = encodeResource(behavior);
  source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  await writePack(
    cwd,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      maximumPlayers: 1,
      actLengths: { move: 60000 },
      games: [
        {
          id: "race",
          name: "Race",
          about: "Go north.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          endings: [{ ...goal, when: at(gallery) }],
        },
      ],
    })),
  );
  const routine = await run("winnability", "--max-positions", "3");
  expect(routine).toMatchObject({
    result: {
      complete: false,
      forcedWin: null,
      routes: {
        edges: [
          { sources: ["timing", "routine"], step: { kind: "setup", player: 1, outcomes: [0, 0] } },
          { sources: ["timing", "routine"], step: { kind: "setup", player: 1, outcomes: [0, 1] } },
        ],
      },
    },
  });
  expect(
    await replay([routine.result.routes.edges[1].step, { player: 1, kind: "move", exit: "north" }]),
  ).toEqual({
    status: "ok",
    refusal: null,
    result: { ending: "home", elapsedMs: "60000", steps: 2 },
  });
});
