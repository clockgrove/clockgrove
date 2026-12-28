// test-tier: 1
// test-seconds: 6.6
// test-claim: Only inspectors trace a private birth to the opening, while a visitor can ask an eyewitness.
// test-reason: Needs the installed pack, real Worker grants, guest tools and the prompt sent for Talk.
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeBrowserScope,
  decodeCanonicalNode,
  decodeOpaqueId,
  decodeRecordedWhy,
  type OpeningCause,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  packBuild,
  REPO_ROOT,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import {
  composeResearchInternalRead,
  composeRuntime,
  type RuntimeEnvironment,
} from "../src/cloudflare-entry.js";
import { poster } from "./guest-shared-world.js";
import { growersModel, serving } from "./wickerfold-world.js";
import { connectionString } from "./world-fixture.js";

it("keeps the opening behind the witness and the owner's inspectors", async ({
  onTestFinished,
}) => {
  const scratch = await temporaryDirectory();
  onTestFinished(() => scratch.dispose());
  const pack = join(scratch.path, "pack");
  const original = join(REPO_ROOT, "worlds/mirror-room");
  await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
  const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
  manifest.openingRun = { durationMs: { $bigint: "15000" } };
  const perception = JSON.parse(
    await readFile(join(pack, "resources/policies/perception.json"), "utf8"),
  );
  perception.policy.access = [];
  // Let the witness hear the visitor across the same distance it can see.
  perception.policy.modalities.push({
    modality: "sound",
    range: perception.policy.modalities[0].range,
  });
  const visitors = {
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
  let memories: string[] = [];
  const model = await growersModel((_asked, prompt) => {
    const [, { content }] = JSON.parse(prompt);
    const { untrusted } = JSON.parse(content[0].text.split("\n", 1)[0]);
    memories = untrusted
      .filter((r: { key?: string }) => r.key)
      .map((r: { text: string }) => r.text);
    const source = untrusted.find(
      (r: { key?: string; text: string }) => r.key && r.text.includes("resource.consumed"),
    )?.key;
    return {
      reply: [
        source
          ? { text: "I consumed something from the weights.", source }
          : { text: "I do not know." },
      ],
      command: null,
    };
  }, onTestFinished);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      bundleLocalWorker(scratch.path),
      pack,
      join(scratch.path, "games"),
      model.origin,
    );
    await serve("provision", async (world, call) => {
      const start = await call("start_world", { key: "first" });
      expect(start.error).toBe(false);
      const { token, world: scope } = start.value;
      const post = poster(world.origin);
      const owner = world.owner.credential;
      const journal = await post("/v1/runtime/journal", { schemaVersion: 1, ...scope }, owner);
      expect(journal.status).toBe(200);
      const page = (await journal.json()) as {
        opening: OpeningCause[];
        events: { type: string; commandId: string }[];
      };
      const genesis = page.events.find((e) => e.type === "WorldGenesisCreated")!;
      expect(page.opening).toContainEqual(
        expect.objectContaining({
          simulationTime: "5000",
          rule: expect.objectContaining({ id: "mirror-room.strike", trigger: "schedule" }),
        }),
      );
      const drink = page.opening.find((e) => e.type === "resource.consumed")!;
      expect(drink).toMatchObject({
        simulationTime: "9000",
        actor: "mirror-room.witness",
        target: "mirror-room.weights",
      });
      const why = (credential: string, entry: object) =>
        post("/v1/runtime/why", { version: 1, ...scope, ...entry }, credential);
      const source = { eventId: drink.eventId };
      const birth = { commandId: genesis.commandId };
      const chain = await post(
        "/v1/runtime/causal-chain",
        { schemaVersion: 1, ...scope, ...source },
        owner,
      );
      expect(chain.status).toBe(200);
      expect(decodeCanonicalNode(await chain.json())).toMatchObject({ opening: page.opening });
      expect((await why(owner, { eventId: drink.eventId + "-unknown" })).status).toBe(404);
      for (const entry of [source, birth]) {
        const response = await why(owner, entry);
        expect(response.status).toBe(200);
        expect(decodeRecordedWhy(await response.json())).toMatchObject({
          ...birth,
          privacyClass: "operator_evidence",
          opening: page.opening,
        });
      }
      const env = {
        HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
        WORLD_AUTHORIZATION_DATABASE_URL: connectionString(
          fixture.environment,
          undefined,
          "clockgrove_world_reader",
        ),
        PROVIDER_ENVIRONMENT: "local",
      } as RuntimeEnvironment;
      const { authentication } = composeRuntime(env);
      const principalId = decodeOpaqueId(world.owner.principalId, "PrincipalId");
      const member = await authentication.world.resolveWorld(
        principalId,
        decodeBrowserScope(scope),
      );
      if (!member || member.banned === true) throw new Error("Missing active owner membership");
      expect(member.grants).toContain("runtime:world-inspect");
      expect(member.privacyCeiling.allowedCategories).toContain("operator_evidence");
      const research = await composeResearchInternalRead(env, authentication)(
        {
          scope,
          principalId,
          personaId: member.personaId,
          actorId: drink.actor!,
          sessionId: "session-witness",
          messageId: "message-why",
        },
        "why",
        birth,
      );
      const evidence = JSON.parse(research.content[0]!.text);
      expect(evidence).toMatchObject({ ...birth, privacyClass: "public_scene" });
      expect(evidence).not.toHaveProperty("opening");
      for (const entry of [source, birth]) expect((await why(token, entry)).status).toBe(403);
      for (const tool of ["shared_look", "shared_wait"]) {
        const read = await call(tool, { token });
        expect(read.error).toBe(false);
        if (tool === "shared_wait") expect(read.value.perceived).toEqual([]);
        expect(JSON.stringify(read.value)).not.toMatch(
          /opening:|resource.consumed|mirror-room.strike/u,
        );
      }
      const talk = await call("shared_talk", {
        token,
        personId: "mirror-room.witness",
        text: "What did you consume from the weights in the chamber?",
      });
      expect(talk.error, JSON.stringify(talk.value?.error)).toBe(false);
      expect(model.turns, talk.value.outcome?.reason).toBeGreaterThan(0);
      expect(memories).toContainEqual(
        expect.stringMatching(/episode resource\.consumed .*mirror-room.weights/u),
      );
      expect(talk.value.outcome.reply.text).toContain("I consumed something from the weights.");
      expect(JSON.stringify(talk.value)).not.toContain("opening:");
    });
  });
});
