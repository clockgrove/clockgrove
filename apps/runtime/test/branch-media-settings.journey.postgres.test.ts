// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: A branch member's Settings read reports media entitlements under its own branch
//   membership without routing, materializing or recording anything on the untouched branch.
//   A membership ending during the read withholds the entire answer.

// Issue 1482: a branch member's Settings read reports media entitlements under the Settings
// authorization alone; it neither requires the fork's physical membership nor materializes the
// branch's untouched partition.
import { decodeSettingsView } from "@clockgrove/contracts";
import { PostgreSqlWorldAuthorizationReader } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { allowedMediaOf } from "../src/visitors.js";
import { RuntimeWorker } from "../src/worker.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { issuerAuthentication, observationAuthenticator } from "./living-hall-fixture.js";
import { truthOf, withClient } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const FILE = "apps/runtime/test/branch-media-settings.journey.postgres.test.ts";
const RUNTIME = "local-reader-session";
const no = { allowed: false, reason: "world_disallows" };

it("reads a branch member's media entitlements without routing or materializing the branch", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: async (fixture) => {
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
              SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe'])),
                  privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}'
            WHERE principal_id = 'principal-runtime'`,
        );
      },
    });
  await withNativeWorldOwner(
    async (owner) => {
      const { branchTimelineId: branch } = await forkAsFixtureMember(owner, "branch-media");
      // A branch membership of its own, distinct from the fork's physical membership.
      await grantFixtureConversation(owner, branch);
      const durable = () =>
        owner.sql(
          `SELECT (SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id='${branch}')
               || '/' || (SELECT count(*) FROM clockgrove.partition_states WHERE timeline_id='${branch}')
               || '/' || (SELECT count(*) FROM clockgrove.partition_schedules WHERE timeline_id='${branch}')`,
        );
      const before = await durable();
      const read = await owner.request(
        "/v1/runtime/settings",
        { version: 1, ...owner.scope, timelineId: branch },
        RUNTIME,
      );
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      expect(decodeSettingsView(read.body).media).toEqual({
        picture: no,
        ambient_sound: no,
        voice: no,
        comic_strip: no,
        gazette: no,
        video: no,
      });
      expect(await durable()).toBe(before);

      // End the live membership after the pack query, before it returns to Settings.
      const { environment } = owner.fixture;
      const { provider, mapping } = issuerAuthentication(environment);
      const authenticator = observationAuthenticator(
        provider,
        {
          resolveWorld: (principal, scope) =>
            withClient(
              environment,
              (client) =>
                new PostgreSqlWorldAuthorizationReader(client).resolveWorld(principal, scope),
              environment.PGDATABASE,
              "clockgrove_world_reader",
            ),
        },
        mapping,
      );
      let revoked = false;
      const worker = new RuntimeWorker(authenticator, {
        getSpace: () => {
          throw new Error("settings must not route");
        },
        allowedMedia: async (scope, context) => {
          const policies = await withClient(environment, (client) =>
            new PostgreSqlCommandOwner(client).installedPolicies(scope, context),
          );
          await owner.sql(`UPDATE clockgrove.world_memberships SET revoked_at=now()
            WHERE membership_id='${context.worldMembershipId}'`);
          revoked = true;
          return allowedMediaOf(policies);
        },
      });
      const denied = await worker.fetch(
        new Request("http://runtime.test/v1/runtime/settings", {
          method: "POST",
          headers: {
            authorization: `Bearer ${await owner.token(RUNTIME)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: 1, ...owner.scope, presents: "both" }),
        }),
      );
      expect(revoked).toBe(true);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: "authorization_refused" });
    },
    { modelRoutes: false },
  );
}, 240_000);
