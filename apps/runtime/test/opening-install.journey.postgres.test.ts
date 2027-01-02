// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: A town retains the exact private opening for kept births, refusing missing or corrupt history.
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { provisionWorld, storedPackBirth } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import {
  PostgreSqlKeptWorldStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeCanonicalBytes } from "@clockgrove/simulator";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  packBuild,
  REPO_ROOT,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { packWorld } from "../local/world-pack.js";
import { seedProvisioningBirth } from "../src/provisioning-birth.js";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

it("recovers a checked opening from the installed town after the source is gone", async () => {
  const scratch = await temporaryDirectory();
  try {
    const pack = scratch.path;
    const original = join(REPO_ROOT, "worlds/mirror-room");
    await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
    manifest.openingRun = { durationMs: { $bigint: "6000" } };
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    await expect(packWorld(pack)).rejects.toThrow("opening-run.json");
    const built = await packBuild(pack, join(pack, "artifact.json"));
    expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
    const { source, artifact, birth } = await packWorld(pack);
    const path = join(pack, "opening-run.json");
    const text = await readFile(path, "utf8");
    const decoded = decodeCanonicalBytes(Buffer.from(text));
    if (!decoded.ok) throw new Error("invalid recorded opening");
    const body = decoded.value as Record<string, unknown>;
    await writeFile(path, canonicalBytes({ ...body, cognitiveEvents: [] }));
    await expect(packWorld(pack)).rejects.toThrow("MALFORMED_INPUT");
    await rm(path);
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { tenantId, worldId, timelineId } = birth.world;
      const authorization = {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        principalId: decodeOpaqueId("installer", "PrincipalId"),
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
      };
      await truthOf(
        fixture,
      )(`INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenantId}', 'town');
 INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','installer')`);
      await withClient(fixture.environment, async (client) => {
        const request = { authorization, caseId: "install", artifact, source };
        const install = () =>
          provisionWorld(request, {
            store: new PostgreSqlWorldProvisioningStore(client),
            genesis: { seed: ({ artifact, source }) => seedProvisioningBirth(artifact, source) },
            decodeResource,
          });
        const town = await install();
        expect(await install()).toEqual(town);
        const stored = await new PostgreSqlKeptWorldStore(client).readTown(authorization, {
          worldId,
          timelineId,
        });
        const shared = storedPackBirth(stored, decodeResource);
        expect(shared.genesis.authoringDeclarations?.openingRun).toBe(text);
        expect(shared.genesis.state.simulationTime).toBe(0n);
        expect(body).toMatchObject({
          run: { finalState: { simulationTime: 6000n } },
          cognitiveEvents: expect.arrayContaining([
            expect.objectContaining({
              draft: expect.objectContaining({
                actorId: "mirror-room.mirror",
                payload: expect.objectContaining({ sourceEventType: "resource.transferred" }),
              }),
            }),
          ]),
        });
      });
    });
  } finally {
    await scratch.dispose();
  }
});
