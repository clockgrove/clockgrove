// test-tier: 1
// test-seconds: 4.8
// test-claim: Only players after the reveal get the recorded opening alternatives.
// test-reason: Requires installed birth, PostgreSQL and MCP guest authorization.
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
  packBuild,
  REPO_ROOT,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
import { guestWorlds } from "./guest-shared-world.js";
import { playerRequest } from "./player-request.js";

it("compares arrivals only for players after the reveal", async ({ onTestFinished }) => {
  const scratch = await temporaryDirectory();
  onTestFinished(() => scratch.dispose());
  const pack = join(scratch.path, "pack");
  const original = join(REPO_ROOT, "worlds/mirror-room");
  await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
  const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
  manifest.openingRun = {
    durationMs: { $bigint: "10000" },
    alternatives: [
      { id: "hall.quiet", skipRule: "mirror-room.strike", occurrence: 1 },
      { id: "hall.later", skipRule: "mirror-room.strike", occurrence: 2 },
    ],
  };
  const perception = JSON.parse(
    await readFile(join(pack, "resources/policies/perception.json"), "utf8"),
  );
  perception.policy.access = [];
  // Let the witness hear the visitor across the same distance it can see.
  perception.policy.modalities.push({
    modality: "sound",
    range: perception.policy.modalities[0].range,
  });
  const game = {
    id: "seed",
    name: "Seed",
    about: "Find its origin.",
    players: { min: 1, max: 2 },
    start: { on: "players" },
    endings: [
      {
        id: "late",
        name: "Late",
        how: "It gets late.",
        says: "It is late.",
        when: { is: "elapsed", ms: 3600000000 },
        result: "neither",
      },
    ],
  };

  const visitors = {
    games: [{ ...game, revealKnowledge: true }],
    schemaVersion: 1,
    type: "clockgrove.visitor-policy",
    sharedGuests: true,
    entrySpaceId: "mirror-room.chamber",
    spaces: [{ id: "mirror-room.chamber", name: "Chamber", description: "A room.", exits: [] }],
    entities: [{ id: "mirror-room.witness", name: "Witness", description: "A witness." }],
  };
  for (const [name, policy] of Object.entries({ perception, visitors })) {
    const path = "policies/" + name + ".json";
    const bytes = JSON.stringify(policy);
    await writeFile(join(pack, "resources", path), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = manifest.policies.find((p: { path: string }) => p.path === path);
    if (existing) existing.sha256 = sha256;
    else manifest.policies.push({ id: "mirror-room." + name, version: 1, path, sha256 });
  }
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  const built = await packBuild(pack, join(pack, "artifact.json"));
  expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
  const start = await guestWorlds(onTestFinished);
  const { world, client } = await start("village", true, pack);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  onTestFinished(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool(playerRequest(name, args));
    const content = result.content as { text: string }[];
    return { result, content, value: JSON.parse(content[0]!.text) };
  };

  const a = (await call("play_start", {})).value;
  const c = (await call("play_join", { invitation: a.invitation })).value;
  await call("play_join", { token: a.token });
  await call("play_join", { token: c.token });
  const play = async (name: string, args: Record<string, unknown>) =>
    (await call(name, args)).value;
  const gameId = "game-1";
  const act = async (token: string, kind: string, extra: object = {}) => {
    const result = await play("action", { token, kind, ...extra });
    expect(result.outcome.status).toBe("committed");
  };
  await act(a.token, "game-start", { game: "seed" });

  const read = (token: string) => call("play_games", { token });
  expect(JSON.stringify(await read(a.token))).not.toContain("hall.quiet");
  await act(a.token, "game-give-up", { gameId });
  expect(JSON.stringify(await read(c.token))).not.toContain("hall.quiet");
  const { value } = await read(a.token);
  const { opening, words } = value.ended[0].knowledge;
  expect(words).toContain("hall.later changes nothing.");
  const [quiet, later] = opening.alternatives;
  expect(quiet).toMatchObject({
    id: "hall.quiet",
    skipRule: "mirror-room.strike",
    occurrence: 1,
    firstDifference: { simulationTime: "5000", actual: "resource.transferred" },
  });
  expect(later).toMatchObject({
    id: "hall.later",
    unchanged: true,
    firstDifference: null,
    outcome: opening.actual,
  });
  for (const [side, quantity] of [
    [opening.actual, "1"],
    [quiet.outcome, "0"],
  ]) {
    expect(side.entities).toContainEqual(
      expect.objectContaining({
        objectId: "mirror-room.clock",
        spaceId: "mirror-room.chamber",
        resource: { kind: "water", quantity },
      }),
    );
    expect(side.characters).toContainEqual(
      expect.objectContaining({
        actor: "mirror-room.witness",
        beliefs: expect.arrayContaining([
          expect.objectContaining({ words: expect.stringContaining("mirror-room.weights") }),
        ]),
      }),
    );
  }
  expect(JSON.stringify(opening)).not.toContain("cognitiveEvents");
});
