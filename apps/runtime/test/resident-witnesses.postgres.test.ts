// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: A resident answers from the light at each visitor act, even after the light changes.
//  The current light gates the room description in both the prompt and the cited scene, beside the world clock.
import { CAPABILITY_REGISTRY } from "@clockgrove/application";
import { visitorsOf } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  visitorWitnessed,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { actorSystem, describeScene } from "../src/actor-model.js";
import { perceiveScene, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { livingSceneOf } from "../src/observation.js";
import { sayableRecords, sourcedReply } from "../src/reply-claims.js";
import { scriptedJudge } from "./reply-judge.js";
import { visitorFixture } from "./visitor-fixture.js";
import { connectionString, type DatabaseFixture, withClient } from "./world-fixture.js";

it("remembers anonymous footsteps and only the handling done in light", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, authorization, identity, target, route, policy } = await visitorFixture(
      fixture,
      "dark",
    );
    const scope = { ...target, partitionId: route.partitionId, spaceId: route.spaceId };
    const actorId = "beacon.master";
    const perceive = () =>
      perceiveScene(
        {
          HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
        } as RuntimeEnvironment,
        scope,
        {
          ...scope,
          ...authorization,
          ...identity,
          grants: ["runtime:world-observe", "runtime:world-command"],
        } as unknown as Parameters<typeof perceiveScene>[2],
        { actorId },
      );
    const grants = CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe"]);
    const description =
      "Wet coats hang beside the iron stairs. A blue door opens onto the gallery.";
    const records = (scene: Awaited<ReturnType<typeof perceive>>) =>
      sayableRecords({
        memories: [],
        said: [],
        scene,
        spaceId: scope.spaceId,
        personaId: identity.personaId,
        toolCalls: [],
      });
    const digest = () =>
      withClient(fixture.environment, async (client: PostgreSqlClient) => {
        const stored = await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope);
        const { state } = stored.document;
        const body = visitorsOf(state).body(identity)!;
        const visit = await visitorWitnessed(
          client,
          authorization,
          { ...scope, ...identity },
          body,
          stored.coveredHeadSequence,
          actorId,
        );
        // Keep the same populated entity list even when the room prose is hidden.
        const hall = livingSceneOf({ ...scope, spaceId: body.spaceId! }, state);
        const local = describeScene(hall, state, { actorId, visitors: policy }, visit);
        expect(local.things.map(({ objectId }) => objectId)).toEqual(
          expect.arrayContaining(["beacon.master", "beacon.hammer"]),
        );
        return local.digest
          .split("\n")
          .filter((line) => line.startsWith("You ") || line.startsWith("The visitor "));
      });
    const objectId = "beacon.hammer";
    const arrival = "You heard someone arrive.";
    expect((await submit("join")).value.status).toBe("committed");
    expect(await digest()).toEqual([arrival]);
    const dark = await perceive();
    const prompt = actorSystem(grants, dark);
    expect(prompt).toContain("It is too dark to see.");
    expect(prompt).not.toContain(description);
    expect(records(dark).find(({ key }) => key === "scene")?.text).not.toContain(description);
    const handle = async (kind: string, revision: bigint) => {
      expect((await submit("handle-" + revision, { kind, objectId }, revision)).value.status).toBe(
        "committed",
      );
    };
    await handle("pickup", 0n);
    expect(await digest()).toEqual([arrival]);
    await handle("drop", 1n);
    expect(
      (
        await submit(
          "light",
          { action: { kind: "light", target: objectId } },
          null,
          identity,
          "visitor.sense",
        )
      ).value.status,
    ).toBe("committed");
    expect(await digest()).toEqual([arrival]);
    const scene = await perceive();
    const lit = actorSystem(grants, scene);
    expect(scene.things).toEqual(dark.things);
    expect(lit).toContain("It is light here.");
    expect(lit).toContain(description);
    expect(lit).toContain("Time of day: day (morning), 0:01 into the day.");
    const text = "Wet coats hang beside the iron stairs.";
    const reply = await sourcedReply(
      [{ text, source: "scene" }],
      {
        actorId,
        personaId: identity.personaId,
        input: "What is beside the stairs?",
        records: records(scene),
        things: scene.things,
      },
      scriptedJudge(({ record }) => (record?.includes(description) ? "supported" : "unsupported")),
    );
    expect(reply.text).toBe(text);
    expect(reply.sources).toMatchObject([
      { record: { kind: "scene", id: "beacon.hall", revision: Number(scene.revision) } },
    ]);
    await handle("pickup", 2n);
    expect(await digest()).toEqual([
      arrival,
      "You saw the visitor speaking to you pick up an object.",
    ]);
    await handle("drop", 3n);
    expect(await digest()).toEqual([
      arrival,
      "You saw the visitor speaking to you drop an object.",
    ]);
  });
});
