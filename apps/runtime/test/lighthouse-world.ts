import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { onTestFinished } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { recoverPlayerMedia } from "../src/cloudflare-entry.js";
import { buildWorker, eventClient, poster } from "./guest-shared-world.js";
import { standInMedia } from "./player-media-stand-in.js";
import { playerRequest, playerValue } from "./player-request.js";
import { wholeTool } from "./whole-turn.js";
import { connectionString } from "./world-fixture.js";

const LIGHTHOUSE = path.resolve(
  import.meta.dirname,
  "../../../examples/world-packs/shared-lighthouse",
);
const VISITORS = "policies/visitors.json";
export const PAINTED = "A ship under two moons.";
export const TAPED = "The tide comes at seven.";

// biome-ignore lint/suspicious/noExplicitAny: answers are read by the shape each assertion expects.
export type Body = Record<string, any>;

export const hands = {
  archetypes: [],
  acceptsGifts: [],
  bindings: [
    {
      policyId: "beacon.hands",
      policyVersion: "1",
      scopeType: "world",
      scopeId: "clockgrove.shared-lighthouse",
      rules: { drop: "allow", pickup: "allow", moveWithinSpace: "allow", crossSpace: "allow" },
    },
  ],
};

/** The lighthouse with a photograph and a cassette of its author's, and a dark gallery. */
async function lighthouse(
  hum: boolean | string,
  effects: boolean,
  hearing: boolean,
  art: boolean,
  darkTower: boolean,
  witnesses: boolean,
  games?: readonly object[],
  places?: readonly object[],
): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-open-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await cp(LIGHTHOUSE, pack, { recursive: true });
  const file = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(file), VISITORS) as {
    entities: { id: string }[];
    spaces: { id: string }[];
  };
  const media: Record<string, object> = {
    "beacon.lamp": {
      ...(effects && { light: { flame: true, heat: true } }),
      media: { kind: "photograph", description: PAINTED, assetId: "beacon.two-moons" },
    },
    "beacon.larder": {
      media: { kind: "recording", transcript: TAPED, playerId: "beacon.cistern" },
    },
    "beacon.cistern": { discoverBy: "touch" },
  };
  const bytes = encodeResource({
    ...policy,
    entities: policy.entities.map((item) => ({ ...item, ...media[item.id] })),
    spaces: policy.spaces.map((space) =>
      space.id === "beacon.upper" || (darkTower && space.id === "beacon.tower")
        ? { ...space, dark: true }
        : space,
    ),
    livingOnly: true,
    ...(games && { games }),
    ...(effects && {
      fastenings: [
        ...(witnesses
          ? [
              {
                id: "tower-lock",
                kind: "lock",
                on: { spaceId: "beacon.upper", exit: "up" },
                word: "Seabird",
                withstands: 30,
              },
            ]
          : []),
        {
          id: "catch",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "east" },
          withstands: 10,
        },
        {
          id: "gallery-latch",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "north" },
          withstands: 10,
        },
        {
          id: "larder-latch",
          kind: "latch",
          on: { entityId: "beacon.larder" },
          withstands: 80,
          ...(witnesses && { fastened: false }),
        },
      ],
    }),
    ...(hum && {
      standingSounds: [
        {
          id: "hum",
          spaceId: "beacon.upper",
          radius: 1,
          ...(effects && { silentWhenBurningIn: ["beacon.hall"] }),
          description: "A low hum",
          fromByExit: { north: "from the north." },
          stopped: typeof hum === "string" ? hum : "The hum stops.",
          returned: "The hum returns.",
        },
      ],
    }),
    allowedMedia: ["picture", "voice", "ambient_sound", ...(art ? ["comic_strip"] : [])],
    guestMedia: ["picture", "voice", "ambient_sound", ...(art ? ["comic_strip"] : [])],
    mobility: effects
      ? { ...hands, archetypes: [{ id: "beacon.lamp-kind", mobility: "world" }] }
      : hands,
    bringing: {
      level: "full",
      photograph: { becomes: "a print", needsLight: true, perVisitor: 2, worldTotal: 3 },
      recording: { becomes: "a tape", needsPlayer: false, perVisitor: 2, worldTotal: 3 },
    },
  });
  await writeFile(file, bytes);
  const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
  if (!hearing)
    manifest.facts = [
      { subject: "visitor", fact: "senses", value: ["sight"], status: "confirmed" },
    ];
  if (effects) {
    const type = "clockgrove.containment";
    manifest.components.push({ type, version: 1 });
    const lamp = manifest.archetypes.find(
      (entry: { id: string }) => entry.id === "beacon.lamp-kind",
    );
    const file = path.join(pack, "resources", lamp.path);
    const kind = decodeResource(await readFile(file), lamp.path) as Body;
    kind.components[type] = { type, version: 1, state: { kind: "object", capacity: 1 } };
    const bytes = encodeResource(kind);
    await writeFile(file, bytes);
    lamp.sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  if (places) {
    const at = "policies/behavior.json";
    const behavior = decodeResource(await readFile(path.join(pack, "resources", at)), at) as Body;
    behavior.policy.places = places;
    const bytes = encodeResource(behavior);
    await writeFile(path.join(pack, "resources", at), bytes);
    manifest.policies.find((entry: { path: string }) => entry.path === at).sha256 = createHash(
      "sha256",
    )
      .update(bytes)
      .digest("hex");
  }
  manifest.policies.find((entry: { path: string }) => entry.path === VISITORS).sha256 = createHash(
    "sha256",
  )
    .update(bytes)
    .digest("hex");
  await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
  return pack;
}

/** A real dev:world on the lighthouse, with a check slot that passes every file with `words`. */
export async function lighthouseWorld(
  words: string,
  run: (world: LighthouseWorld) => Promise<void>,
  {
    hum = false,
    effects = false,
    hearing = true,
    art = false,
    darkTower = false,
    witnesses = false,
    games: tables,
    places,
    testOwner,
    onGuestFixture,
    factory,
    holdMediaTime = false,
    inline = false,
    clock,
    paintings,
    uploads = !factory,
  }: {
    paintings?: (
      pack: string,
    ) => Promise<import("../local/world.js").LocalWorldOptions["paintings"]>;
    uploads?: boolean;
    hum?: boolean | string;
    effects?: boolean;
    hearing?: boolean;
    art?: boolean;
    darkTower?: boolean;
    witnesses?: boolean;
    games?: readonly object[];
    places?: readonly object[];
    holdMediaTime?: boolean;
    inline?: boolean;
    clock?: ReturnType<typeof import("./media-time.js").mediaClock>;
    factory?: Pick<
      import("../local/world.js").LocalWorldOptions,
      "mediaFactory" | "mediaCommand" | "spendCapMicrousd"
    >;
    onGuestFixture?: import("../local/world.js").LocalWorldOptions["onGuestFixture"];
    testOwner?: import("../local/world.js").LocalWorldOptions["testOwner"];
  } = {},
) {
  const checks = await standInMedia(() => words);

  const pack = await lighthouse(hum, effects, hearing, art, darkTower, witnesses, tables, places);
  const scenes = await paintings?.(pack);
  const logged: string[] = [];
  const games = await mkdtemp(path.join(tmpdir(), "lighthouse-games-"));
  onTestFinished(() => rm(games, { recursive: true, force: true }));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        reuseSessions: true,
        pack,
        port: 0,
        seed: effects ? "portable-lamp" : undefined,
        sessionMs: 5 * 60_000,
        guestDirectory: games,
        ...(onGuestFixture && { onGuestFixture }),
        ...(testOwner && { testOwner }),
        onRuntimeLog: (line) => logged.push(line),
        ...(effects && {
          refereeScript: {
            "Undo the latch.": { kind: "act" as const, act: { kind: "unfasten", target: "east" } },
          },
        }),
        ...((holdMediaTime || inline || clock) && {
          workerScript: buildWorker(games, { inline, controlled: !!clock }),
        }),
        ...(clock && { outbound: clock.outbound }),
        ...factory,
        ...(scenes && { paintings: scenes }),
        ...(uploads && {
          playerMedia: checks.playerMedia,
        }),
      },
      ready.resolve,
      stop.promise,
      factory ? crypto.randomUUID() : undefined,
    );
    onTestFinished(async () => {
      stop.resolve();
      await running;
    });
    const live = await Promise.race([ready.promise, running]);
    if (!live) throw new Error("dev:world stopped before ready");
    const sql = async (statement: string): Promise<string> =>
      (await database.psqlQuery(fixture.tools, fixture.environment, statement)).trim();
    /** The scheduled withdrawal sweep, now, whatever waits for its next try. */
    const catchUp = async () => {
      await sql("UPDATE clockgrove.player_media_removals SET next_at=now()");
      await recoverPlayerMedia({
        ...checks.settings,
        HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
      } as unknown as Parameters<typeof recoverPlayerMedia>[0]);
    };
    /** Whether the host's own files, the kept `/mcp` commands and answers among them, hold `text`. */
    const stored = async (text: string) => {
      const files = await readdir(games, { recursive: true, withFileTypes: true });
      const held = files.filter((file) => file.isFile());
      const read = held.map((file) => readFile(path.join(file.parentPath, file.name)));
      return (await Promise.all(read)).some((bytes) => bytes.includes(text));
    };
    await run({ ...(await opened(live, sql)), uploads: checks, sql, catchUp, stored, logged });
  });
}

export interface LighthouseWorld extends Awaited<ReturnType<typeof opened>> {
  readonly uploads: Awaited<ReturnType<typeof standInMedia>>;
  readonly sql: (statement: string) => Promise<string>;
  readonly catchUp: () => Promise<void>;
  readonly stored: (text: string) => Promise<boolean>;
  readonly logged: readonly string[];
}

async function opened(live: LocalWorldReady, sql: (statement: string) => Promise<string>) {
  const { client } = eventClient("lighthouse-guest");
  const answers: string[] = [];
  /** The last answer's cache header, and the picture or sound it carried beside its text. */
  const last: { caching: string | null; carried: Body | undefined } = {
    caching: null,
    carried: undefined,
  };
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`), {
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        last.caching = response.headers.get("cache-control");
        return response;
      },
    }),
  );
  onTestFinished(() => client.close());
  const invoke = async (name: string, args: Body, collect: boolean): Promise<Body> => {
    const result = await client.callTool(playerRequest(name, args));
    const content = collect
      ? await wholeTool(
          result.content as Body[],
          args,
          async (request) =>
            (await client.callTool(playerRequest("play_look", request))).content as Body[],
          sql,
        )
      : (result.content as Body[]);
    const [first, ...more] = content;
    last.carried = more.find(({ type }) => type !== "text");
    answers.push(JSON.stringify({ ...result, content }));
    return playerValue(name, first!.text);
  };
  const tool = (name: string, args: Body) => invoke(name, args, false);
  const whole = (name: string, args: Body) => invoke(name, args, true);
  const post = poster(live.origin);
  /** A visitor's own command over HTTP, as the client builds it, and the same bytes again. */
  const send = async (token: string, action: Body, scope: Body = live.scope) => {
    const context = { version: 1, ...scope };
    const known = (
      (await (
        await post("/v1/runtime/visitors/state", { ...context, remember: false }, token)
      ).json()) as Body
    ).command;
    const { body } = visitorRequest(scope as never, known as never, action as never);
    const command = decodeCanonicalNode(body.command) as Body;
    // The client's own commands leave nothing down yet, so the revision a move needs is added here.
    if (action.kind === "mobility")
      command.expected = { partitionRevision: BigInt(known.partitionRevision) };
    const sent = { ...body, command: encodeCanonicalNode(command) };
    const again = () => post("/v1/runtime/commands", sent, token);
    const answer = await again();
    return { status: answer.status, text: await answer.text(), id: command.commandId, sent, again };
  };
  const move = async (token: string, kind: string, objectId: string, scope?: Body) =>
    (await send(token, { kind: "mobility", action: { kind, objectId } }, scope)).status;
  return { client, live, answers, last, tool, whole, post, send, move };
}
