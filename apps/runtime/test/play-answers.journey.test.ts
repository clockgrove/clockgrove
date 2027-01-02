// test-tier: 0
// test-seconds: 1
// test-claim: A play_* answer keeps the act's outcome whatever the reads after it do, says how time moves while the
//   world is still catching up, and offers the acts the world would take, one it never judged and trades without a
//   plot too. A pending confirmed use resumes the sentence after repeated retries.
//   A place's turn that waits forever ends at its deadline and names the step it waits on.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { attemptSpeech } from "../src/attempt-envelope.js";
import { placeReads } from "../src/guest-citations.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { playStep, unstalled } from "../src/play-metrics.js";
import type { ActsRead } from "../src/visitor-looks/family.js";
import { openActs } from "../src/visitor-looks/registered.js";

afterEach(() => vi.useRealTimers());

const scope = { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" };
const time = { moves: "play", running: true };
const committed = encodeCanonicalNode({
  commandId: "one",
  value: { status: "committed", visitorSpaceId: "hall" },
  events: [],
});
const refused = () => Response.json({ error: "world_catching_up" }, { status: 503 });

/** One `play_act` in a world whose routes answer as `routes` says, by operation name or final path segment. */
async function act(
  routes: Record<string, (request: Request) => Response>,
  input: Record<string, unknown> = { action: { kind: "say", text: "Up we go." } },
) {
  const answers: typeof routes = {
    commandContext: () =>
      Response.json({
        worldMembershipId: "m",
        personaId: "ada",
        routingEpoch: "1",
        authorityEpoch: "1",
        partitionRevision: "1",
      }),
    commands: () => Response.json(committed),
    world: () => Response.json({ time, acts: [{ kind: "sleep" }] }),
    ...routes,
  };
  const answering = handleGuestMcpRequest(
    new Request("https://world.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "play_act",
          arguments: { token: "ada", ...input },
        },
      }),
    }),
    {
      ownOrigin: "https://world.example",
      retrySecret: "a-retry-secret-of-thirty-two-bytes",
      games: async (request) => {
        if (!request.url.endsWith("/guest-actions")) return Response.json({ scope });
        const { answer } = (await request.json()) as { answer?: string };
        return Response.json(
          answer ? { state: "answer", answer } : { state: "run", holder: "one", operation: "one" },
        );
      },
      runtime: async (request) =>
        answers[placeReads.get(request) ?? request.url.split("/").at(-1)!]!(request),
    },
  );
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(60_000);
  const { result } = (await ((await answering) as Response).json()) as {
    result: { isError?: boolean; structuredContent: Record<string, unknown> };
  };
  expect(result.isError, JSON.stringify(result)).toBeUndefined();
  return result.structuredContent;
}

it("keeps an act's outcome when the world can't be read after it, and time while it catches up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const look = vi.fn(refused);
  const waiting = await act({ commands: refused, sceneView: look });
  expect(waiting).toMatchObject({
    outcome: { status: "pending", code: "world_catching_up", retry: expect.any(String) },
    time,
    may: { act: [], undo: false },
  });
  // It waited for the act alone, never a second time to look.
  expect(look).not.toHaveBeenCalled();

  const down = () => {
    throw new Error("the database went away");
  };
  const done = await act({
    sceneView: () => Response.json({ ok: true, spaceId: "hall" }),
    world: down,
  });
  expect(done).toMatchObject({
    outcome: { status: "committed" },
    unobserved: { ok: false, error: "observation_failed" },
  });
  expect(done).not.toHaveProperty("may");
});

it("offers a complete act the look opens that the world never judged, and none it refused", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const open = [
    { kind: "harm-agreement", choice: "present" },
    { kind: "rest" },
    { kind: "drink", objectId: "well" },
  ];
  const look = () =>
    Response.json({ ok: true, spaceId: "hall", care: open.map((act) => ({ act })) });
  const acts = [{ kind: "claim" }, { kind: "let-go" }, { kind: "make" }];
  const ready = [{ kind: "rest", minutes: 1 }];
  const refused = [{ kind: "drink", objectId: "well" }, { kind: "claim" }];
  const world = () => Response.json({ time, acts, ready, refused });
  const { may } = (await act({ sceneView: look, world })) as {
    may: { act: object[]; inputs: object[] };
  };
  expect(may.act).toEqual([{ kind: "wait" }, ...ready, open[0], { kind: "let-go" }]);
  expect(may.inputs).toContainEqual({ kind: "make" });
});

it("offers trades wherever the world has trading, though it has no plots", async () => {
  const kinds = async (trading: object) => {
    const world = {
      authorization: { principalId: "guest:ada" },
      visitor: { ...scope, personaId: "ada", worldMembershipId: "m" },
      roles: [],
      timed: false,
      visitors: async () => [],
      installed: { policy: { entities: [] } },
      state: { simulationTime: 5n, entities: [], ...trading },
    } as unknown as ActsRead;
    const acts = (await openActs(world)).map(({ kind }) => kind);
    return acts.filter((kind) => /^(?:trade|plot)-/u.test(kind));
  };
  const trades = ["trade-offer", "trade-accept", "trade-decline", "trade-withdraw"];
  expect(await kinds({ trades: [] })).toEqual(trades);
  expect(await kinds({})).toEqual([]);
});

it("offers a game whose players choose their start once for each start still open", async () => {
  const ada = { principalId: "guest:ada", personaId: "ada", worldMembershipId: "m" };
  const ben = { principalId: "guest:ben", personaId: "ben", worldMembershipId: "n" };
  const starts = {
    allocation: { by: "choice" },
    initial: [{ id: "a" }, { id: "b" }],
    late: { refuse: "The ferry has left." },
  };
  const game = { game: "ferry", gameId: "g", players: [{ ...ben, status: "playing" }] };
  const world = {
    authorization: { principalId: ada.principalId },
    visitor: { ...scope, ...ada },
    roles: [],
    timed: false,
    visitors: async () => [ben],
    installed: {
      policy: {
        entities: [],
        games: [
          {
            ...{ id: "ferry", players: { min: 2, max: 2 }, start: { on: "players" }, atOnce: 2 },
            ...{ starts, endings: [] },
          },
        ],
      },
    },
    state: {
      simulationTime: 5n,
      entities: [],
      games: {
        open: [{ ...game, invited: [ada], assignments: [{ by: ben, start: { id: "a" } }] }],
        ended: [],
      },
    },
  } as unknown as ActsRead;
  const acts = (await openActs(world)).filter(({ kind }) => /^game-/u.test(kind));
  expect(acts).toEqual([
    { kind: "game-start", game: "ferry", startId: "a" },
    { kind: "game-start", game: "ferry", startId: "b" },
    { kind: "game-join", gameId: "g", startId: "b" },
  ]);
});

it("offers a test of skill only once its game began, and a claim's renewal while a side has the thing", async () => {
  const side = { game: "duel", gameId: "g", sideId: "reds" };
  const world = (since?: bigint) =>
    ({
      authorization: { principalId: "guest:ada" },
      visitor: { ...scope, personaId: "ada", worldMembershipId: "m" },
      roles: [],
      timed: false,
      visitors: async () => [],
      installed: {
        policy: {
          entities: [],
          ownership: {
            schemaVersion: 1,
            claims: { standing: "stays", lapse: { afterMs: 9, warnMs: 1, tending: ["keep"] } },
          },
          games: [
            {
              id: "duel",
              players: { min: 2, max: 2 },
              start: { on: "players" },
              tests: [{ id: "climb" }],
              endings: [],
            },
          ],
        },
      },
      state: {
        simulationTime: 5n,
        claims: [{ place: "thing", id: "lamp" }],
        entities: [
          {
            objectId: "lamp",
            ownership: { owner: { kind: "persona", personaId: "ada" }, by: "claim" },
          },
        ],
        games: {
          open: [
            {
              ...side,
              since,
              players: [
                {
                  principalId: "guest:ada",
                  personaId: "ada",
                  worldMembershipId: "m",
                  status: "playing",
                },
              ],
              invited: [],
              sides: [{ id: "reds", holds: { things: ["lamp"] } }],
            },
          ],
          ended: [],
        },
      },
    }) as unknown as ActsRead;
  const kinds = async (since?: bigint) => (await openActs(world(since))).map(({ kind }) => kind);
  const gathering = await kinds();
  expect(gathering).not.toContain("try");
  expect(gathering).toContain("own-keep");
  // The side has it, so what only an owner may do is not offered.
  expect(gathering).not.toContain("own-release");
  expect(await kinds(1n)).toContain("try");
});

it("offers to pass a turn only to the player whose turn it is", async () => {
  const seat = (name: string) => ({
    ...{ principalId: `guest:${name}`, personaId: name, worldMembershipId: name },
    status: "playing",
  });
  const passes = async (name: string, turns: boolean) => {
    const phases = [{ id: "choose", rule: "ordered", end: { count: 1 } }];
    const world = {
      authorization: { principalId: `guest:${name}` },
      visitor: { ...scope, personaId: name, worldMembershipId: name },
      roles: [],
      timed: false,
      visitors: async () => [],
      installed: {
        policy: {
          entities: [],
          games: [
            {
              ...{
                id: "table",
                players: { min: 1, max: 2 },
                start: { on: "players" },
                endings: [],
              },
              ...(turns && { turns: { acts: ["take"], pieces: [], leaveOnExit: false, phases } }),
            },
          ],
        },
      },
      state: {
        simulationTime: 5n,
        entities: [],
        games: {
          open: [
            {
              ...{ game: "table", gameId: "g", since: 1n, invited: [] },
              players: [seat("ada"), seat("ben")],
            },
          ],
          ended: [],
        },
      },
    } as unknown as ActsRead;
    return (await openActs(world)).filter(({ kind }) => kind === "game-pass");
  };
  expect(await passes("ada", true)).toEqual([{ kind: "game-pass", gameId: "g" }]);
  expect(await passes("ben", true)).toEqual([]);
  expect(await passes("ada", false)).toEqual([]);
});

it("ends a place's turn that waits forever and names what it waits on", async () => {
  vi.useFakeTimers();
  const turn = unstalled(40_000, async () => {
    await playStep("guest store", async () => undefined);
    return playStep("database", () => new Promise<string>(() => undefined));
  });
  await vi.advanceTimersByTimeAsync(40_000);
  expect(await turn).toEqual({ stalled: ["database"] });
  expect(await unstalled(40_000, async () => "answer")).toBe("answer");
  expect(vi.getTimerCount()).toBe(0);
});

it("continues after a pending confirmed use is recovered by retry alone", async () => {
  const words = "Open the chart then go north";
  const warning = await act(
    {
      commands(request) {
        attemptSpeech.get(request)!.nextAct = words.indexOf("go north");
        return Response.json(
          encodeCanonicalNode({
            commandId: "chart:act",
            events: [],
            value: {
              status: "refused",
              refusal: { code: "confirmation-required", reason: "Open it?" },
              ruling: { act: { kind: "use", use: "unroll", targetId: "desk" } },
            },
          }),
        );
      },
    },
    { words },
  );
  const { confirm } = warning.outcome as { confirm: string };
  const unavailable = { commands: () => Response.json({ error: "unavailable" }, { status: 503 }) };
  const pending = await act(unavailable, { words, confirm });
  const again = await act(unavailable, { retry: (pending.outcome as { retry: string }).retry });
  const commands = vi.fn((_request: Request) => Response.json(committed));
  const recovered = await act({ commands }, { retry: (again.outcome as { retry: string }).retry });
  expect(recovered.results).toMatchObject([
    { position: 1, words: "Open the chart then", outcome: { status: "committed" } },
    { position: 2, words: "go north", outcome: { status: "committed" } },
  ]);
  const sent = await Promise.all(
    commands.mock.calls.map(async ([request]) =>
      decodeCanonicalNode(((await request.json()) as { command: unknown }).command),
    ),
  );
  expect(sent).toMatchObject([
    { payload: { use: "unroll", confirmCommandId: "chart:act" } },
    { type: "visitor.referee", payload: { action: "go north" } },
  ]);
});
