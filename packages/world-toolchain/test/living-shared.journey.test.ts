// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 6
// test-claim: Living commands check survivors, distinct starters, shared handling and forced play against resident replies.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";

const hammer = "beacon.hammer";
async function check(
  mode:
    | "choice"
    | "pair"
    | "role"
    | "signed"
    | "listed"
    | "hidden"
    | "bound"
    | "gift"
    | "lift"
    | "resident"
    | "plain"
    | "held"
    | "safe"
    | "detour",
) {
  const cwd = await mkdtemp(join(tmpdir(), "shared-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const source = await privateLighthouseSource();
  // Keep the room stationary so pass and rejoin cycles can close.
  for (const { path } of source.manifest.cognitiveSeeds) delete source.resources[path];
  source.manifest.cognitiveSeeds = [];
  const path = "policies/behavior.json";
  const behavior = decodeResource(source.resources[path]!, path) as Json;
  delete behavior.policy.environment;
  delete behavior.policy.utility;
  delete behavior.policy.wellbeing;
  behavior.policy.hungerPerInterval = 0;
  source.resources[path] = encodeResource(behavior);
  source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  const bodies = mode === "choice" || mode === "pair";
  if (bodies)
    source.manifest.facts = [
      { subject: "fin", fact: "hands", value: 0, status: "confirmed" },
      { subject: "paw", fact: "hands", value: 2, status: "confirmed" },
    ];
  const lift = mode === "lift" || mode === "hidden";
  const role = mode === "role" || mode === "signed" || mode === "listed";
  if (lift)
    source.manifest.facts = [{ subject: hammer, fact: "people", status: "confirmed", value: 2 }];
  const resident = mode === "resident" || mode === "safe" || mode === "detour";
  const handling = mode === "gift" || lift;
  await writePack(
    cwd,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      maximumPlayers: mode === "choice" ? 1 : 2,
      ...(bodies && { carrying: true, bodies: [{ id: "fin" }, { id: "paw" }] }),
      entities: policy.entities.map((item) =>
        mode === "hidden" && item.id === hammer ? { ...item, discoverBy: "touch" } : item,
      ),
      spaces: policy.spaces.map(({ denyEntry: _, ...space }) => ({
        ...space,
        exits: space.exits.filter(
          (e) => (handling || mode === "held" || mode === "detour") && e.name === "north",
        ),
      })),
      mobility: {
        ...policy.mobility,
        acceptsGifts: [],
        archetypes: policy.mobility!.archetypes.map((a) => ({
          ...a,
          mobility:
            a.id === "beacon.hammer-kind" || (mode === "resident" && a.id === "beacon.chair-kind")
              ? "world"
              : "anchored",
        })),
        bindings: [
          ...policy.mobility!.bindings,
          ...(role || mode === "bound" || mode === "resident"
            ? [
                {
                  policyId: "hands",
                  policyVersion: "1",
                  scopeType: role ? "role" : "persona",
                  scopeId: role ? "keeper" : "ada",
                  rules: { pickup: "deny" },
                },
              ]
            : []),
        ],
      },
      games: [
        {
          id: "race",
          name: "Race",
          about: "Take the hammer.",
          start: { on: "players" },
          ...(bodies && {
            starts: {
              allocation: { by: "choice" },
              initial: [
                { id: "first", body: "fin" },
                { id: "second", body: "paw" },
              ],
              late: { refuse: "Full." },
            },
          }),
          players: {
            min: mode === "choice" ? 1 : 2,
            max: 2,
            ...(mode === "listed" && { roles: ["world-member", "keeper"] }),
            ...(mode === "signed" && { guests: false, roles: ["warden"] }),
          },
          ...(resident && {
            turns: {
              acts: ["take"],
              pieces: mode === "resident" ? [hammer, "beacon.chair"] : [hammer],
              leaveOnExit: false,
              characters: [
                { actorId: "beacon.master", model: { alias: "choose", maxCostMicrousd: 1 } },
              ],
              phases: [{ id: "take", rule: "ordered", end: { count: 1 } }],
            },
          }),
          endings: [
            {
              id: "home",
              name: "Home",
              how: "Take it.",
              says: "Done.",
              result: "win",
              ...(mode === "safe" && { others: "win" }),
              when:
                mode === "held" || mode === "detour"
                  ? { is: "player-in", space: "beacon.gallery" }
                  : handling
                    ? { is: "thing-in", thing: hammer, space: "beacon.gallery" }
                    : { is: "player-holds", thing: hammer },
            },
            ...(mode === "held"
              ? [
                  {
                    id: "lost",
                    name: "Lost",
                    how: "Take it.",
                    says: "Lost.",
                    result: "loss",
                    when: { is: "player-holds", thing: hammer },
                  },
                ]
              : []),
          ],
        },
      ],
    })),
  );
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected flat steps");
  });
  const run = async (name: string, extra: Record<string, string> = {}) =>
    JSON.parse(
      JSON.stringify(
        await commands.get("pack " + name)!.run({ "--pack": cwd, "--game": "race", ...extra }),
      ),
    );
  const checked = await run(resident ? "winnability-worst-case" : "winnability", {
    "--max-positions": mode === "hidden" ? "160" : handling ? "60" : "100",
  });
  if (!handling) expect(checked.result.complete, checked.refusal?.message).toBe(true);
  expect(checked.result, JSON.stringify(checked.refusal)).toHaveProperty("routes");
  return {
    ...checked,
    cutoff: () => run("winnability", { "--max-positions": "2" }),
    replay: (steps: object[]) => run("walkthrough", { "--steps": JSON.stringify(steps) }),
  };
}

it("identifies a missing body only for a party the game can start with", async () => {
  const choice = await check("choice");
  expect(choice.refusal).toMatchObject({
    code: "TRAP",
    message: "Starting party (fin) cannot win. Missing body: paw.",
  });
  expect(choice.result.impossibleParty).toEqual({
    party: [{ start: "first", body: "fin" }],
    walk: [{ kind: "setup", player: 1, outcomes: [0] }],
    missingBody: "paw",
  });
  const cutoff = await choice.cutoff();
  expect(cutoff.refusal.code).toBe("INCOMPLETE");
  expect(cutoff.result).not.toHaveProperty("impossibleParty");
  expect((await choice.replay(choice.result.walkthrough)).result.ending).toBe("home");
  const pair = await check("pair");
  expect(pair.refusal).toBeNull();
  expect(pair.result.walkthrough).toEqual([
    { kind: "setup", player: 1, outcomes: [0] },
    { kind: "pickup", player: 2, objectId: hammer },
  ]);
});

it("requires a win without a departed helper and seats each distinct starter", async () => {
  const plain = await check("plain");
  expect(plain).toMatchObject({
    status: "ok",
    result: { complete: true, walkthrough: [{ player: 1, kind: "pickup", objectId: hammer }] },
  });
  const held = await check("held");
  expect(held.result.stranded).toMatchObject({
    players: [
      { spaceId: "beacon.hall", held: [hammer] },
      { spaceId: "beacon.hall", held: [] },
    ],
    walk: [{ player: 1, kind: "pickup", objectId: hammer }],
  });
  const bound = await check("bound");
  expect(bound).toMatchObject({
    refusal: { code: "TRAP" },
    result: {
      complete: true,
      stranded: {
        players: [
          { persona: "guest-1", spaceId: null, held: [] },
          { persona: "ada", spaceId: "beacon.hall", held: [] },
        ],
        directions: [expect.stringContaining("guest-1"), "Player 1 leaves"],
        walk: [
          { kind: "setup", outcomes: [0, 1] },
          { player: 1, kind: "leave" },
        ],
      },
    },
  });
  const openings = bound.result.routes.edges.filter((e: { from: number }) => e.from === 0);
  expect(
    openings.map((e: { seating: { persona: string }[] }) => e.seating.map((s) => s.persona)),
  ).toEqual([
    ["guest-1", "guest-2"],
    ["guest-1", "ada"],
    ["ada", "guest-1"],
  ]);
  expect(
    await bound.replay([openings[2].step, { kind: "pickup", player: 1, objectId: hammer }]),
  ).toMatchObject({ refusal: { code: "STEP_FAILED" } });
});

it("seats a mobility role with and without a separate admission role", async () => {
  for (const mode of ["role", "signed"] as const) {
    const { result, refusal, replay } = await check(mode);
    expect(refusal.code).toBe("TRAP");
    const openings = result.routes.edges.filter((e: { from: number }) => e.from === 0);
    const ordinary = ["world-member", mode === "signed" ? "warden" : "world-guest"];
    const keeper = mode === "signed" ? [...ordinary, "keeper"] : ["world-member", "keeper"];
    expect(
      openings.map((e: { seating: { roles: string[] }[] }) => e.seating.map((s) => s.roles)),
    ).toEqual([
      [ordinary, ordinary],
      [ordinary, keeper],
      [keeper, ordinary],
      [keeper, keeper],
    ]);
    expect(
      await replay([openings[2].step, { kind: "pickup", player: 1, objectId: hammer }]),
    ).toMatchObject({ refusal: { code: "STEP_FAILED" }, result: { index: 1 } });
  }
});

it("tries each listed role at both seats and plays the mixed opening", async () => {
  const { result, replay } = await check("listed");
  const openings = result.routes.edges.filter((e: { from: number }) => e.from === 0);
  const guest = ["world-member", "world-guest"];
  const member = ["world-member"];
  const keeper = ["world-member", "keeper"];
  expect(
    openings.map((e: { seating: { roles: string[] }[] }) => e.seating.map((s) => s.roles)),
  ).toEqual([
    [guest, guest],
    [guest, member],
    [guest, keeper],
    [member, guest],
    [member, member],
    [member, keeper],
    [keeper, guest],
    [keeper, member],
    [keeper, keeper],
  ]);
  const mixed = openings[7];
  const take = { kind: "pickup", player: 2, objectId: hammer };
  expect(result.routes.edges).toContainEqual(
    expect.objectContaining({ from: mixed.to, step: take }),
  );
  expect(await replay([mixed.step, take])).toMatchObject({
    status: "ok",
    result: { ending: "home" },
  });
  expect(await replay([mixed.step, { ...take, player: 1 }])).toMatchObject({
    refusal: { code: "STEP_FAILED" },
    result: { index: 1 },
  });
});

it("replays a repeated anonymous lift invitation through the current menu", async () => {
  const { result, replay } = await check("hidden");
  const steps = result.walkthrough;
  const accept = steps.findIndex((s: { act?: { kind: string } }) => s.act?.kind === "accept");
  expect(steps[accept]?.act).toMatchObject({ help: "lift", objectId: "pending-lift" });
  const ask = steps[accept - 1];
  expect(ask.act.kind).toBe("lift");
  const decline = result.routes.edges.find(
    (e: { step: { act?: { kind: string; objectId: string } } }) =>
      e.step.act?.kind === "decline" && e.step.act.objectId === "pending-lift",
  ).step;
  expect(
    await replay([...steps.slice(0, accept), decline, ask, ...steps.slice(accept)]),
  ).toMatchObject({ status: "ok", result: { ending: "home" } });
});

it("describes offers, consent, recall and a shared carry on the walk", async () => {
  for (const mode of ["gift", "lift"] as const) {
    const { result, replay } = await check(mode);
    const edges = result.routes.edges;
    const words = (kind: string) =>
      edges.find((e: { step: { act?: { kind: string } } }) => e.step.act?.kind === kind)?.says;
    if (mode === "gift") {
      expect(words("give")).toMatch(/give|offer/i);
      expect(words("accept-gift")).toMatch(/accept/i);
      expect(words("recall")).toMatch(/call|return/i);
    } else {
      expect(words("lift")).toMatch(/lift/i);
      expect(words("accept")).toMatch(/agree/i);
      expect(edges.some((e: { says?: string }) => e.says?.includes("carry together north"))).toBe(
        true,
      );
      expect(await replay(result.walkthrough)).toMatchObject({
        status: "ok",
        result: { ending: "home" },
      });
    }
  }
});

it("finds the first opening without a forced win across resident replies", async () => {
  const safe = await check("safe");
  expect(safe).toMatchObject({ status: "ok", result: { forcedWin: true, unforced: null } });
  const detour = await check("detour");
  expect(detour).toMatchObject({
    refusal: { code: "NOT_FORCED" },
    result: {
      forcedWin: true,
      unforced: { walk: [{ player: 1, kind: "pickup", objectId: hammer }] },
    },
  });
  const { result, refusal } = await check("resident");
  expect(refusal.code).toBe("NOT_FORCED");
  expect(result).toMatchObject({
    complete: true,
    forcedWin: false,
    unforced: { players: [{ persona: "ada" }], walk: [{ kind: "setup", outcomes: [1] }] },
  });
  const replies = result.routes.edges.filter(
    (e: { from: number }) => e.from === result.unforced.position,
  );
  expect(replies.map((e: { step: object }) => e.step)).toEqual(
    [0, 1].map((n) => ({ kind: "game-pass", player: 1, outcomes: [n] })),
  );
});
