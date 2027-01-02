// test-tier: 1 (30s)
// test-reason: Starts a living pack
// test-seconds: 5
// test-claim: Living search settles player acts and authored exits and names unresolved choices.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { livingCommands } from "../src/living-checks.js";

const hall = "beacon.hall";
const gallery = "beacon.gallery";
const goal = {
  id: "top",
  name: "Top",
  how: "Climb.",
  says: "Up.",
  result: "win",
  when: { is: "player-in", space: gallery },
};
async function search(
  mode:
    | "rope"
    | "cards"
    | "ask"
    | "return"
    | "wait"
    | "sound"
    | "shove"
    | "quit"
    | "agree"
    | "missing",
) {
  const cwd = await mkdtemp(join(tmpdir(), "living-actions-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const n = mode === "rope" || mode === "cards" ? 2 : 1;
  const outcome = (result: string) => ({ name: "Stop", says: "Stopped.", result });
  const when = {
    rope: goal.when,
    cards: { is: "player-laid", piece: "red", pile: "top" },
    return: goal.when,
    ask: { is: "acted", act: "ask" },
    wait: { is: "elapsed", ms: 60000 },
    sound: { is: "sensed", sound: "hum" },
    shove: { is: "acted", act: "shove" },
    missing: { is: "acted", act: "say" },
    quit: goal.when,
    agree: goal.when,
  }[mode];
  await writePack(
    cwd,
    await editVisitorPolicy(await privateLighthouseSource(), (p) => ({
      ...p,
      livingOnly: true,
      sharedGuests: true,
      maximumPlayers: n,
      // Let the keeper finish walking before asking for the hammer after a pickup and drop.
      ...(mode === "return" && { actLengths: { pickup: 600000 } }),
      spaces: p.spaces.map(({ denyEntry: _, ...s }) => ({
        ...s,
        exits:
          s.id === hall && ["rope", "ask"].includes(mode)
            ? [
                { name: "north", to: gallery },
                ...(mode === "rope" ? [{ name: "rope", to: gallery, way: { steady: true } }] : []),
              ]
            : mode === "rope" && s.id === gallery
              ? [{ name: "back", to: hall }]
              : [],
      })),
      entities: p.entities.map((e) =>
        mode === "return" && e.id === "beacon.master"
          ? { ...e, manner: { heeds: ["take", "give", "drop"] } }
          : mode === "ask" && e.id === "beacon.master"
            ? { ...e, manner: { heeds: ["go"] } }
            : e,
      ),
      mobility: {
        ...p.mobility,
        archetypes: p.mobility!.archetypes.map((a) => ({
          ...a,
          mobility: mode === "return" && a.id === "beacon.hammer-kind" ? "world" : "anchored",
        })),
      },
      ...(mode === "sound" && {
        standingSounds: [
          {
            id: "hum",
            spaceId: hall,
            radius: 1,
            silentWhenBurningIn: [gallery],
            description: "A hum.",
            stopped: "Quiet.",
            returned: "Again.",
          },
        ],
      }),
      ...(mode === "cards" && {
        holdings: [
          {
            id: "cards",
            game: "race",
            stream: "weather",
            pieces: ["red", "blue", "green"].map((id) => ({ id, name: id })),
            deal: 1,
            outside: "nothing",
            piles: [{ id: "top", face: "up" }],
          },
        ],
      }),
      games: [
        {
          id: "race",
          name: "Race",
          about: "Climb.",
          players: { min: n, max: n },
          start: { on: "players" },
          ...(["quit", "agree"].includes(mode) && {
            givingUp: outcome(mode === "quit" ? "win" : "loss"),
            agreeing: outcome(mode === "agree" ? "win" : "loss"),
          }),
          endings: [{ ...goal, when, ...(["quit", "agree"].includes(mode) && { result: "loss" }) }],
        },
      ],
    })),
  );
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected flat steps");
  });
  const run = async (name: string, opts: Record<string, string>) =>
    JSON.parse(
      JSON.stringify(
        await commands.get("pack " + name)!.run({ "--pack": cwd, "--game": "race", ...opts }),
      ),
    );
  const { result } = await run("winnability", {
    "--max-positions": mode === "cards" ? "80" : "48",
  });
  if (result.walkthrough)
    expect(
      await run("walkthrough", { "--steps": JSON.stringify(result.walkthrough) }),
    ).toMatchObject({ status: "ok" });
  return result;
}

it("requests and receives help with a steady way", async () => {
  const { routes } = await search("rope");
  const request = routes.edges.find(
    (e: { step: { act?: { kind: string } } }) => e.step.act?.kind === "steady",
  );
  expect(request.step).toMatchObject({ player: 1, act: { exit: "rope", personId: "guest-2" } });
  expect(routes.edges).toContainEqual(
    expect.objectContaining({
      from: request.to,
      step: expect.objectContaining({
        player: 2,
        act: { kind: "accept", help: "steady", personId: "guest-1", exit: "rope" },
      }),
    }),
  );
});
it("passes a held piece, draws and lays from the player's hand", async () => {
  const result = await search("cards");
  expect(result.walkthrough.at(-1)).toMatchObject({
    kind: "lay",
    pieceIds: ["red"],
    pileId: "top",
  });
  const steps = result.routes.edges.map((e: { step: unknown }) => e.step);
  expect(steps).toContainEqual(
    expect.objectContaining({ kind: "pass", player: 1, personId: "guest-2" }),
  );
  expect(steps).toContainEqual({
    player: 1,
    kind: "draw-card",
    holdingId: "cards",
    pileId: "draw",
  });
});
it("asks the keeper to go, waits, shoves and listens for a standing sound", async () => {
  for (const [mode, kind] of [
    ["ask", "ask"],
    ["wait", "wait"],
    ["shove", "shove"],
    ["sound", "listen"],
  ] as const) {
    const result = await search(mode);
    expect(result.walkthrough, mode).toMatchObject([{ player: 1, kind: "offer", act: { kind } }]);
  }
});
it("scores giving up and agreement as the pack specifies", async () => {
  for (const mode of ["quit", "agree"] as const) {
    const [won, lost] = mode === "quit" ? ["gave-up", "agreed"] : ["agreed", "gave-up"];
    expect(await search(mode)).toMatchObject({
      complete: true,
      reached: [won],
      lostEnding: lost,
      unreachable: [],
      walkthrough: [{ act: { kind: mode === "quit" ? "game-give-up" : "game-agree" } }],
    });
  }
});
it("names an unbounded utterance and withholds negative claims", async () => {
  const result = await search("missing");
  expect(result).toMatchObject({
    complete: false,
    omitted: expect.arrayContaining(["unresolved operands: say"]),
    routes: { complete: false, goals: [{ attainable: null }] },
  });
  expect(result).not.toHaveProperty("unreachable");
});

it("asks for the hammer back even without an acted condition", async () => {
  const { routes } = await search("return");
  const ask = (act: string) =>
    expect.objectContaining({
      kind: "ask",
      characterId: "beacon.master",
      act,
      ...(act === "give" && { toId: "guest-1" }),
      thingId: "beacon.hammer",
    });
  const take = routes.edges.find(
    (e: { step: { act?: { act?: string } } }) => e.step.act?.act === "take",
  );
  expect(take.step.act).toEqual(ask("take"));
  for (const act of ["give", "drop"]) {
    expect(routes.edges).toContainEqual(
      expect.objectContaining({
        from: take.to,
        step: expect.objectContaining({ player: 1, act: ask(act) }),
      }),
    );
  }
});
