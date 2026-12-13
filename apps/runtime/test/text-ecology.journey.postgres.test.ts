import { expect, it, onTestFinished } from "vitest";
import {
  decodeBrowserScope,
  decodeOpaqueId,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { runTextClient } from "../../../packages/client/text/text-client.js";
import { FIXTURE_PACK } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

it("reads public Ecology against dev:world and refuses foreign scopes without ending text input", async () => {
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let ready!: (value: LocalWorldReady) => void;
  const readiness = new Promise<LocalWorldReady>((resolve) => {
    ready = resolve;
  });
  const running = runLocalWorld({ pack: FIXTURE_PACK, port: 0, sessionMs: 60_000 }, ready, stopped);
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      stop();
      await running;
    })());
  onTestFinished(cleanup);
  try {
    const {
      origin,
      scope: rawScope,
      player,
    } = await Promise.race([
      readiness,
      running.then(() => {
        throw new Error("dev:world exited before ready");
      }),
    ]);
    const scope = decodeBrowserScope(rawScope);
    const printed: string[] = [];
    let credential = player.credential;
    const input = async function* () {
      yield "ecology";
      credential = "invalid-credential";
      yield "ecology";
      credential = player.credential;
      yield "ecology extra";
      yield "ecology";
      yield "help";
      yield "quit";
    };
    const client = await runTextClient({
      origin,
      scope,
      credential: async () => credential,
      input: input(),
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const ecology = printed.filter((text) => text.startsWith("Ecology: "));
    expect(ecology).toHaveLength(2);
    expect(ecology[1]).toBe(ecology[0]);
    expect(JSON.parse(ecology[0]!.slice("Ecology: ".length))).toEqual({
      version: 1,
      ...scope,
      privacyClass: "public_scene",
      revision: "0",
      simulationTime: "8640000000",
      weather: { rainIntensity: 0 },
      resources: [
        "fixture.trash-can",
        "fixture.snack-dish",
        "fixture.den-stash",
        "fixture.pantry-bin",
      ]
        .map((objectId) => ({ objectId, kind: "food", quantity: 0 }))
        .concat([{ objectId: "fixture.water-bowl", kind: "water", quantity: 0 }]),
      vegetation: ["fixture.cedar", "fixture.herb"].map((objectId) => ({
        objectId,
        stage: 0,
        growingMs: "0",
        wetness: 0,
        wetnessRemainder: "0",
        integratedAt: "8640000000",
      })),
      envelope: { status: "not_configured" },
    });
    expect(printed).toContain("ecology refused: malformed-token\n");
    expect(printed).toContain("usage: ecology\n");
    expect(printed.at(-1)).toContain("ecology");
    expect(printed.join("")).not.toContain(player.credential);
    const world = new WorldClient(origin);
    for (const foreign of [
      { tenantId: decodeOpaqueId("other-tenant", "TenantId") },
      { worldId: decodeOpaqueId("other-world", "WorldId") },
      { timelineId: decodeOpaqueId("other-timeline", "TimelineId") },
      { spaceId: decodeOpaqueId("other-space", "SpaceId") },
    ])
      await expect(
        world.readEcology(
          async () => player.credential,
          { ...scope, ...foreign },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ status: 403 });
    const household = await world.readEcology(
      async () => player.credential,
      { ...scope, spaceId: decodeOpaqueId("fixture.zz-household-store", "SpaceId") },
      new AbortController().signal,
    );
    expect(household.resources).toEqual([
      { objectId: "fixture.household-food", kind: "food", quantity: 4096 },
      { objectId: "fixture.household-water", kind: "water", quantity: 4096 },
    ]);
    expect(household.vegetation).toEqual([]);
  } finally {
    await cleanup();
  }
});
