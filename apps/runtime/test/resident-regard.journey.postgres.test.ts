// test-tier: 1
// test-seconds: 25
// test-claim: A resident who saw a theft questions, then turns away, the thief who talks to it until the things are back, and nobody else; its model is told so without a name.
// test-reason: Two guests talk through a running Worker and PostgreSQL world, without and with a model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { type Call, growersModel, serving } from "./wickerfold-world.js";

const keeper = "beacon.master";
const HELD = `SELECT count(*) FROM clockgrove.actor_beliefs WHERE actor_id='${keeper}' AND payload ? 'deed'`;
const stolen = ["beacon.hammer", "beacon.chair"];

it("questions and turns away a thief until the things are back", { timeout: 300_000 }, async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-regard-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = await buildVisitorWorldSource(true);
  const { manifest, resources } = source;
  const path = "policies/behavior.json";
  const behavior = decodeResource(resources[path]!, path) as Json;
  const owner = { kind: "character", objectId: keeper };
  behavior.policy.ownership = {
    schemaVersion: 1,
    open: ["beacon.hall"],
    belongings: stolen.map((objectId) => ({ objectId, owner })),
  };
  const deeds = {
    type: "clockgrove.deed-policy",
    schemaVersion: 1,
    encounters: ["forgive"],
    confidence: { seen: 4500, heard: 4500 },
  };
  manifest.policies.push({ id: "beacon.deeds", path: "policies/deeds.json", version: 1 });
  for (const [file, value] of [
    [path, behavior],
    ["policies/deeds.json", deeds],
  ] as const) {
    resources[file] = encodeResource(value);
    manifest.policies.find((entry: Json) => entry.path === file).sha256 = await sha256Hex(
      resources[file],
    );
  }
  const pack = await editVisitorPolicy(source, (policy) => ({
    ...policy,
    sharedGuests: true,
    entities: policy.entities.map((one) =>
      one.id === keeper ? { ...one, unavailable: "Mind the stairs." } : one,
    ),
  }));
  await writePack(join(directory, "pack"), pack);
  let prompt = "";
  const model = await growersModel((_, turn) => {
    prompt = turn;
    return { reply: [{ text: "Leave me be." }], command: null };
  }, onTestFinished);
  const script = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = (origin?: string) =>
      serving(fixture, script, join(directory, "pack"), join(directory, "games"), origin);
    const playing = (call: Call) => {
      const act = async (token: string, tool: string, fields: object) => {
        const { outcome } = (await call(tool, { token, ...fields })).value;
        expect(outcome).toMatchObject({ status: "committed" });
        return outcome;
      };
      const talk = async (token: string) =>
        (await act(token, "shared_talk", { personId: keeper, text: "Good day." })).reply.text;
      // Deeds are believed after the act that did them.
      const believed = (count: number) =>
        expect
          .poll(() => adminSql(fixture.environment, HELD), { timeout: 30_000 })
          .toBe(String(count));
      return { act, talk, believed };
    };
    let thief = { token: "", personaId: "" };
    await serve()("provision", async (_, call) => {
      const { act, talk, believed } = playing(call);
      thief = (await call("shared_join")).value;
      const other = (await call("shared_join")).value.token;
      expect(await talk(thief.token)).toBe("Mind the stairs.");
      for (const [at, line] of [
        "Was it you who took something?",
        "No. I don't trust you enough to do that.",
      ].entries()) {
        await act(thief.token, "shared_carry", { act: "pickup", thingId: stolen[at] });
        await believed(at + 1);
        expect(await talk(thief.token)).toBe(line);
        expect(await talk(other)).toBe("Mind the stairs.");
      }
    });
    await serve(model.origin)("resume", async (_, call) => {
      const { talk } = playing(call);
      expect(await talk(thief.token)).toBe("Leave me be.");
      expect(prompt).toContain("You refuse to deal with the person talking to you");
      expect(prompt).not.toContain(thief.personaId);
      expect(prompt).not.toContain(`Guest ${thief.personaId.slice(14, 20)}`);
    });
    await serve()("resume", async (_, call) => {
      const { act, talk, believed } = playing(call);
      for (const thingId of stolen)
        await act(thief.token, "shared_carry", { act: "give", thingId, toId: keeper });
      await believed(4);
      expect(await talk(thief.token)).toBe("Mind the stairs.");
    });
  });
});
