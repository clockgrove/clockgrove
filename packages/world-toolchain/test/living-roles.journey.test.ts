// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 4
// test-claim: Living packs validate guest access before build and play under the reported membership.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { lighthouseGameSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { writePack } from "../../simulator/test/fixtures/winnability.js";
import {
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
} from "../../world-pack-sdk/src/index.js";
import { installToolchain } from "./installed-runtime.js";

async function lighthouse() {
  const cwd = await mkdtemp(join(tmpdir(), "game-roles-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const source = await lighthouseGameSource("tower");
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  // Parsing fills in what giving up does. Written back, it would be the author's own losing end.
  const { givingUp: _, ...game } = policy.games![0]!;
  async function pack(roles: string[], guests?: boolean) {
    const players = { ...game.players, roles, ...(guests !== undefined && { guests }) };
    source.resources[path] = encodeResource({ ...policy, games: [{ ...game, players }] });
    source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
      source.resources[path],
    );
    await writePack(cwd, source);
  }
  function run(command: string, ...args: string[]) {
    const result = spawnSync(
      process.execPath,
      ["node_modules/.bin/clockgrove", "pack", command, "--pack", ".", ...args],
      { cwd, encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    const reply = JSON.parse(result.stdout);
    expect(result.status).toBe(reply.exitCode);
    return reply;
  }
  return { cwd, pack, run };
}

it("uses both guest roles and no owner role in search and walkthrough", async () => {
  const { pack, run } = await lighthouse();
  const roles = ["world-member", "world-guest"];
  for (const role of roles) {
    await pack(["warden", role]);
    const win = run("winnability", "--game", "climb");
    expect(win).toMatchObject({
      status: "ok",
      result: { scope: { guests: true, role, roles }, complete: true },
    });
    expect(
      run("walkthrough", "--game", "climb", "--steps", JSON.stringify(win.result.walkthrough)),
    ).toMatchObject({ status: "ok", result: { ending: "tower", roles, guests: true } });
  }
});

it("refuses unavailable roles at validation and before writing a pack", async () => {
  const { cwd, pack, run } = await lighthouse();
  await pack(["warden", "keeper"]);
  for (const reply of [run("validate"), run("build", "--out", "built")]) {
    expect(reply.refusal).toMatchObject({
      code: "INVALID_POLICY",
      message:
        "climb (Lighthouse) requires one of [warden, keeper]. Guests have only world-member, world-guest. Set players.guests to false for signed-in players.",
    });
  }
  expect(existsSync(join(cwd, "built"))).toBe(false);
});

it("checks signed-in players and owner-assigned roles only when declared", async () => {
  const { pack, run } = await lighthouse();
  for (const eligible of [["world-member"], ["warden", "keeper"]]) {
    await pack(eligible, false);
    expect(run("validate")).toMatchObject({ status: "ok" });
    const roles = eligible.length === 1 ? ["world-member"] : ["world-member", "warden"];
    const win = run("winnability", "--game", "climb");
    expect(win).toMatchObject({
      status: "ok",
      result: { scope: { guests: false, roles, eligible }, complete: true },
    });
    expect(
      run("walkthrough", "--game", "climb", "--steps", JSON.stringify(win.result.walkthrough)),
    ).toMatchObject({ status: "ok", result: { ending: "tower", roles, guests: false } });
    expect(
      run(
        "walkthrough",
        "--game",
        "climb",
        "--steps",
        JSON.stringify([{ player: 1, action: { kind: "move", exit: "north" } }]),
      ),
    ).toMatchObject({ refusal: { code: "NOT_FOR_GUESTS" }, result: { guests: false, eligible } });
  }
});
