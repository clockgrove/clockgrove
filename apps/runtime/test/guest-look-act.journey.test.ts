// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 1.4
// test-claim: A guest plays a cave over /mcp where look and act agree: a light says whether it is
//   lit, redundant light or extinguish is refused without a turn, dark exits match, listed actions
//   name only listed ids, authored listen refusals are offered, and take and put-out are not act
//   verbs
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { bundleLocalWorker } from "../local/world.js";
import { privateGameDefinition, serializePrivateGameDefinition } from "../local/world-pack.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
type World = InstanceType<typeof Miniflare>;

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
const ORIGIN = "https://cave.example";
const HUM = "Whatever hums here keeps quiet in the light. Try the dark.";

let owner: string;
let script: string;
let definition: Uint8Array;
let world: World | undefined;

beforeAll(async () => {
  owner = await mkdtemp(path.join(tmpdir(), "guest-look-act-"));
  const source = await lighthouseSource((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.gallery" })),
    // The grouped stones first, so the first entity a lit look shows is a group's handle.
    entities: [
      ...policy.entities.filter(({ id }) => id === "beacon.chair" || id === "beacon.glass"),
      ...policy.entities.filter(({ id }) => id !== "beacon.chair" && id !== "beacon.glass"),
    ].map((item) => {
      if (item.id === "beacon.hammer") return { ...item, light: { flame: true, heat: true } };
      if (item.id === "beacon.larder") return { ...item, discoverBy: "listen" };
      if (item.id === "beacon.chair" || item.id === "beacon.glass")
        return { ...item, group: "stones" };
      return item;
    }),
    stateConditions: [
      { entityId: "beacon.larder", state: "found", actions: ["listen"], dark: true, reason: HUM },
    ],
    game: {
      points: [{ id: "top", when: { kind: "moved", spaceId: "beacon.tower" } }],
      win: { points: ["top"] },
    },
  }));
  const published = await privateGameDefinition(source as never);
  if (!published) throw new Error("the pack defines no private game");
  definition = serializePrivateGameDefinition(published.definition);
  script = await bundleLocalWorker(owner, ENTRY);
}, 60_000);

afterAll(async () => {
  await world?.dispose();
  await rm(owner, { recursive: true, force: true });
});

async function start(): Promise<World> {
  const digest = createHash("sha256").update(definition).digest("hex");
  world = new Miniflare(
    convertV4MiniflareOptions({
      name: "guest-look-act",
      host: "127.0.0.1",
      rootPath: owner,
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      resourcePersistencePath: path.join(owner, "cave"),
      cf: false,
      durableObjects: { PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true } },
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: {
        RUNTIME_ORIGIN: ORIGIN,
        CLIENT_ORIGINS: "[]",
        TRUSTED_ISSUERS: "[]",
        PROVIDER_ENVIRONMENT: "local",
        PRIVATE_GAME_DEFINITION: digest,
      },
    }),
  );
  await world.ready;
  await (await world.getR2Bucket("ASSETS_BUCKET")).put(
    privateGameDefinitionKey(digest),
    definition,
  );
  return world;
}

async function guest(world: World) {
  const client = new Client(
    { name: "guest", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const response = await world.dispatchFetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(request.method === "POST" && { body: await request.text() }),
      });
      return new Response(response.body, {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      });
    },
  });
  await client.connect(transport);
  expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as { text: string }[];
    return { error: result.isError === true, value: JSON.parse(first!.text) };
  };
  const { value } = await call("start_game", {});
  const as = { gameId: value.gameId, token: value.token };
  const act = (action: object) => call("act", { ...as, action });
  return {
    act,
    started: value as { answer: { look: { entities: { id: string }[] } }; suggestions: object[] },
    /** A look whose listed actions name only ids it lists, and whose examines all answer. */
    async look() {
      const { error, value: view } = await call("look", as);
      expect(error).toBe(false);
      const ids = (list: { id: string }[]) => list.map(({ id }) => id);
      const named = [...ids(view.things), ...ids(view.exits), ...ids(view.people)];
      for (const { kind, ...operands } of view.actions) {
        for (const [key, operand] of Object.entries(operands))
          if (key !== "use") expect(named, `${kind} ${key}`).toContain(operand);
        if (kind === "examine")
          expect((await act({ kind, ...operands })).error, `examine ${operands.objectId}`).toBe(
            false,
          );
      }
      return view;
    },
  };
}

const kinds = (view: { actions: { kind: string }[] }) => view.actions.map(({ kind }) => kind);
const hammer = (list: { id: string; lit?: boolean }[]) =>
  list.find(({ id }) => id === "beacon.hammer")?.lit;

it("plays a cave over /mcp where look and act agree and a light says whether it is lit", async () => {
  const player = await guest(await start());

  // Entries 1, 4, 5: a lit hall lists the unlit hammer, listen for the hidden larder, and the
  // grouped stones under no id an action names.
  let view = await player.look();
  expect(view.answer.light).toBe("daylight");
  // Entry 4: the opening examine names the first thing look lists, not the group's handle that
  // leads the answer's entities, and act answers it.
  const [first] = view.things as { id: string; description: string }[];
  expect(player.started.answer.look.entities[0]!.id).toMatch(/^visitor-group-/u);
  expect(view.things.map(({ id }: { id: string }) => id)).not.toContain(
    player.started.answer.look.entities[0]!.id,
  );
  const opening = { kind: "examine", objectId: first!.id };
  expect(player.started.suggestions).toContainEqual(opening);
  expect(view.actions).toContainEqual(opening);
  const examined = await player.act(opening);
  expect(examined.error).toBe(false);
  expect(examined.value.observation).toBe(first!.description);
  expect(examined.value.turn).toBe(0);
  expect(hammer(view.things)).toBe(false);
  expect(hammer(view.answer.look.entities)).toBe(false);
  expect(kinds(view)).toEqual(expect.arrayContaining(["listen", "touch", "light"]));
  expect(kinds(view)).not.toContain("extinguish");
  const listened = await player.act({ kind: "listen" });
  expect(listened.value.refusal).toEqual({ code: "state-condition", reason: HUM });
  expect(listened.value.turn).toBe(0);

  // Entry 1: lighting and putting out the carried hammer in daylight flips its flag in the act
  // answer and in the next look. Entry 2: the redundant twin is refused and spends no turn.
  expect((await player.act({ kind: "pickup", objectId: "beacon.hammer" })).value.turn).toBe(1);
  // Entry 1: a light in the open chest is still in view, so every act answer says it is out.
  const put = await player.act({
    kind: "put",
    objectId: "beacon.hammer",
    containerId: "beacon.chest",
  });
  expect(put.value).toMatchObject({ turn: 2 });
  expect(hammer(put.value.look.entities)).toBe(false);
  expect(hammer((await player.act({ kind: "listen" })).value.look.entities)).toBe(false);
  view = await player.look();
  expect(hammer(view.things)).toBe(false);
  expect(view.actions).toContainEqual({ kind: "pickup", objectId: "beacon.hammer" });
  expect((await player.act({ kind: "pickup", objectId: "beacon.hammer" })).value.turn).toBe(3);
  for (const [kind, lit, turn, reason] of [
    ["light", true, 4, "The Hammer is already lit."],
    ["extinguish", false, 5, "The Hammer is not lit."],
  ] as const) {
    const changed = await player.act({ kind, target: "beacon.hammer" });
    expect(changed.error).toBe(false);
    expect(changed.value.refusal).toBeUndefined();
    expect(changed.value).toMatchObject({ turn, light: "daylight" });
    expect(hammer(changed.value.inventory)).toBe(lit);
    view = await player.look();
    expect(hammer(view.things)).toBe(lit);
    expect(hammer(view.answer.inventory)).toBe(lit);
    expect(kinds(view)).toContain(lit ? "extinguish" : "light");
    expect(kinds(view)).not.toContain(kind);
    const again = await player.act({ kind, target: "beacon.hammer" });
    expect(again.value.refusal).toEqual({ code: "light-unchanged", reason });
    expect(again.value.turn).toBe(turn);
    expect(hammer(again.value.inventory)).toBe(lit);
  }

  // Entry 3: with the light out, the dark gallery's act answers name the remembered way back,
  // the exits the next look lists.
  for (const [action, turn] of [
    [{ kind: "move", exit: "north" }, 6],
    [{ kind: "listen" }, 7],
  ] as const) {
    const moved = await player.act(action);
    expect(moved.error).toBe(false);
    expect(moved.value).toMatchObject({ turn, light: "dark" });
    expect(moved.value.look.exits).toEqual([{ name: "south" }]);
    view = await player.look();
    expect(view.exits.map(({ id }: { id: string }) => id)).toEqual(["south"]);
    expect(hammer(view.things)).toBe(false);
    expect(kinds(view)).toEqual(expect.arrayContaining(["move", "listen", "touch", "light"]));
  }

  // Entry 6: one verb per action; the old synonyms fail the act input schema.
  for (const action of [
    { kind: "take", objectId: "beacon.hammer" },
    { kind: "put-out", target: "beacon.hammer" },
  ])
    expect(await player.act(action)).toEqual({
      error: true,
      value: { ok: false, status: 400, code: "invalid_tool_input" },
    });
}, 60_000);
