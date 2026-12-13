import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
        "fixture.den-stash",
        "fixture.pantry-bin",
        "fixture.snack-dish",
        "fixture.trash-can",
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

it("reports an installed ecology envelope as unavailable without inventing healthy status or measurements", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "text-ecology-envelope-"));
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let running: Promise<void> | undefined;
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      stop();
      try {
        await running;
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    })());
  onTestFinished(cleanup);
  try {
    const pack = path.join(temporary, "pack");
    await cp(FIXTURE_PACK, pack, { recursive: true });
    const policy = JSON.stringify({
      type: "clockgrove.ecology-envelope-policy",
      schemaVersion: 1,
      windowMs: 86400000,
      measures: Object.fromEntries(
        [
          "population",
          "foodAvailability",
          "averageUnmetNeeds",
          "shelterUse",
          "eventVolume",
          "modelCalls",
          "dormantActivations",
          "storageGrowth",
        ].map((name) => [name, { min: 0, max: 10000 }]),
      ),
    });
    await writeFile(path.join(pack, "resources/policies/envelope.json"), policy);
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.policies.push({
      id: "fixture.envelope",
      version: 1,
      path: "policies/envelope.json",
      sha256: createHash("sha256").update(policy).digest("hex"),
    });
    await writeFile(manifestPath, JSON.stringify(manifest));
    let ready!: (value: LocalWorldReady) => void;
    const readiness = new Promise<LocalWorldReady>((resolve) => {
      ready = resolve;
    });
    running = runLocalWorld({ pack, port: 0, sessionMs: 60_000 }, ready, stopped);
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
    const printed: string[] = [];
    const client = await runTextClient({
      origin,
      scope: decodeBrowserScope(rawScope),
      credential: async () => player.credential,
      input: (async function* () {
        yield "ecology";
        yield "quit";
      })(),
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const ecology = printed.filter((text) => text.startsWith("Ecology: "));
    expect(ecology).toHaveLength(1);
    expect(JSON.parse(ecology[0]!.slice("Ecology: ".length)).envelope).toEqual({
      status: "unavailable",
      reason: "complete_window_measurements_unavailable",
    });
    expect(ecology[0]).not.toContain("modelCalls");
  } finally {
    await cleanup();
  }
});
