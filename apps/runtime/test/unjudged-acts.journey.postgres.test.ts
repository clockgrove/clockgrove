// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: When someone acts while a player's choices are being read, the read still says that none was judged and
//   which kinds stay withheld, so the complete acts the look opens are offered.
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("reports no choice judged, rather than nothing, once the world moved on during the read", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, identity, target, route, authorization } = await visitorFixture(
      fixture,
      "dark",
    );
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "look",
      requestId: "look",
      codeVersion: "test",
      protocolVersion: 1,
    });
    expect((await submit("join")).value).toMatchObject({ status: "committed" });
    await withClient(fixture.environment, async (client) => {
      const owner = new PostgreSqlCommandOwner(client);
      const read = () => owner.visitorWorld(scope, context);
      const withheld = ["force", "fasten", "unfasten"];
      const still = await read();
      expect(still).toMatchObject({ withheld });
      expect(still.ready).not.toEqual([]);

      // The view is read after the world, and before its choices are judged.
      const { visitorView } = owner.reader;
      vi.spyOn(owner.reader, "visitorView").mockImplementationOnce(async (...asked) => {
        const said = await submit("say", { text: "Hello?" }, null, identity, "visitor.say");
        expect(said.outcome).toBe("committed");
        return visitorView.apply(owner.reader, asked);
      });
      expect(await read()).toMatchObject({ ready: [], refused: [], withheld });
      expect((await read()).ready).not.toEqual([]);
    });
  });
});
