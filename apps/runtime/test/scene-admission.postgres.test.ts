// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8.7
// test-claim: A hibernatable scene socket is admitted only with current authenticated observe
//   authority
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  ContractDecodeError,
  decodeConnectionTicket,
  decodeObserverSceneMessage,
  decodeSceneConnectionControl,
  encodeSceneConnectionControl,
  NO_SCENE_INTEREST,
  parseSceneClientControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  SceneCompatibilityError,
} from "@clockgrove/contracts";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import { TEST_ISSUER } from "../local/test-issuer.js";
import type { RuntimeStateView } from "../src/inspector.js";
import { SPACE_MAILBOX_BOUNDS } from "../src/mailbox.js";
import { fixtureIssuer } from "./living-hall-fixture.js";
import { advanceCommand, truthOf } from "./world-fixture.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

needsOwnDatabaseServer("it counts lock waits in pg_stat_activity");

describe("native authenticated hibernatable scene admission", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns provider, PostgreSQL and workerd",
    async () => {
      await runNativeWorldOwnerProcess(
        "apps/runtime/test/scene-admission.postgres.test.ts",
        "fixture",
        {
          prepare: async (fixture) => {
            await truthOf(fixture)(
              "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-observe')",
            );
          },
        },
      );
    },
    180_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "gates every upgrade and exposes only safe operational metadata",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const resume = {
          protocolVersion: 1,
          type: "resume",
          lastAppliedRevision: null,
        } as const;
        expect(encodeSceneConnectionControl(resume)).toBe(
          '{"protocolVersion":1,"type":"resume","lastAppliedRevision":null}',
        );
        expect(
          parseSceneClientControl(
            '{"protocolVersion":1,"type":"resume","lastAppliedRevision":"0"}',
          ),
        ).toEqual({ ...resume, lastAppliedRevision: 0n });
        expect(
          parseSceneClientControl(
            '{"protocolVersion":1,"type":"ack","revision":"9007199254740993","connectionVersion":7}',
          ),
        ).toEqual({
          protocolVersion: 1,
          type: "ack",
          revision: 9007199254740993n,
          connectionVersion: 7,
        });
        expect(
          encodeSceneConnectionControl({
            protocolVersion: 1,
            type: "ack",
            revision: 9007199254740993n,
            connectionVersion: 7,
          }),
        ).toBe(
          '{"protocolVersion":1,"type":"ack","revision":"9007199254740993","connectionVersion":7}',
        );
        for (const wire of [
          "{",
          '{"protocolVersion":1,"type":"ack","revision":"1","connectionVersion":1,"extra":true}',
          '{"protocolVersion":1,"type":"recovery","reason":"snapshot_required"}',
          '{"protocolVersion":1,"type":"ack","revision":9007199254740992,"connectionVersion":1}',
        ])
          expect(() => parseSceneClientControl(wire)).toThrow(ContractDecodeError);
        expect(() =>
          parseSceneClientControl(
            '{"protocolVersion":2,"type":"resume","lastAppliedRevision":null}',
          ),
        ).toThrow(SceneCompatibilityError);
        expect(
          decodeSceneConnectionControl({
            protocolVersion: 1,
            type: "disconnect",
            reason: "internal_error",
          }),
        ).toEqual({ protocolVersion: 1, type: "disconnect", reason: "internal_error" });
        const defect = new TypeError("native parser defect");
        const parse = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
          throw defect;
        });
        try {
          expect(() => parseSceneClientControl("{}")).toThrow(defect);
        } finally {
          parse.mockRestore();
        }
        const query = new URLSearchParams(owner.scope).toString();
        const route = `/v1/projection?${query}`;
        // The member's token exchanged for a ticket to `scope`, as every client opens the stream.
        const exchange = (scope: Readonly<Record<string, string>>, credential?: string) =>
          owner.request(CONNECTION_TICKET_ROUTE, scope, credential);
        const ticket = async () => {
          const exchanged = await exchange(owner.scope);
          expect(exchanged.status).toBe(200);
          return `${SCENE_TICKET_PREFIX}${decodeConnectionTicket(exchanged.body).ticket}`;
        };
        const carrier = async () => ({
          "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${await ticket()}`,
        });
        const attachments = async () => (await owner.upgrade(`/scene/attachments?${query}`)).json();
        const refuse = async (
          url: string,
          headers: Readonly<Record<string, string>>,
          status: number,
          error: string,
          reason?: string,
        ) => {
          const response = await owner.upgrade(url, headers);
          expect([response.status, response.webSocket, await response.json()]).toEqual([
            status,
            null,
            reason === undefined ? { error } : { error, reason },
          ]);
          expect(await attachments()).toEqual([]);
        };
        await refuse(route, {}, 401, "authentication_refused", "invalid-ticket");
        const heldTicket = await carrier();
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(array_append(grants,'runtime:world-inspect'),'runtime:world-observe')",
        );
        // Without the observe grant no ticket is issued, and one issued before is refused at the join.
        expect(await exchange(owner.scope)).toEqual({
          status: 403,
          body: { error: "authorization_refused" },
        });
        await refuse(route, heldTicket, 403, "authorization_refused");
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(array_append(grants,'runtime:world-observe'),'runtime:world-inspect')",
        );
        await refuse(
          route,
          {
            cookie: "session=local-reader-session",
            "sec-websocket-protocol": SCENE_PROTOCOL,
          },
          401,
          "authentication_refused",
          "invalid-ticket",
        );
        await refuse(
          `${route}&token=local-reader-session`,
          { "sec-websocket-protocol": SCENE_PROTOCOL },
          400,
          "invalid_scene_scope",
        );
        await refuse(
          route,
          {
            "sec-websocket-protocol": `clockgrove.scene.v0, ${await ticket()}`,
          },
          426,
          "unsupported_protocol",
        );
        expect(await exchange(owner.scope, "outsider-session-token")).toEqual({
          status: 403,
          body: { error: "authorization_refused" },
        });
        for (const [field, value] of [
          ["worldId", "world-unapproved"],
          ["timelineId", "timeline-unapproved"],
          ["spaceId", "space-unapproved"],
        ] as const)
          expect(await exchange({ ...owner.scope, [field]: value })).toEqual({
            status: 403,
            body: { error: "authorization_refused" },
          });
        const ceilingTicket = await carrier();
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["operator_evidence"]}'`,
        );
        await refuse(route, ceilingTicket, 403, "authorization_refused");
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`,
        );
        for (const fault of ["expired", "forged"])
          await refuse(
            `/scene/internal?${query}&fault=${fault}`,
            {},
            401,
            "authentication_refused",
          );
        await refuse(`/scene/internal?${query}&fault=stale`, {}, 409, "stale_authority_epoch");
        await refuse(`/scene/internal?${query}&fault=protocol`, {}, 426, "incompatible_protocol");

        // One physical command occupies the existing lane while PostgreSQL blocks its read.
        await owner.request("/mailbox", {
          scope: owner.scope,
          bounds: { ...SPACE_MAILBOX_BOUNDS, maxDepth: 1 },
        });
        await owner.withSqlClient(async (client) => {
          await client.query("BEGIN");
          await client.query("SELECT partition_id FROM clockgrove.partition_states FOR UPDATE");
          const pending = owner.submit(
            advanceCommand(owner.world, "scene-mailbox-held", 120_000n, null),
          );
          try {
            await waitForOwnerSql(
              owner.sql,
              "SELECT count(*) FROM pg_stat_activity WHERE usename='clockgrove_runtime' AND wait_event_type='Lock'",
              "1",
            );
            // Admission counts client entries; depth also counts the command's recovery alarm.
            const full = (await owner.request("/mailbox", { scope: owner.scope })).body as {
              depth: number;
            };
            expect(full.depth).toBeGreaterThanOrEqual(1);
            expect(full).toMatchObject({
              admission: "full",
              active: { kind: "command", commandId: "scene-mailbox-held" },
            });
            expect(
              await owner.submit(advanceCommand(owner.world, "scene-mailbox-full", 120_000n, null)),
            ).toEqual({ status: 503, body: { error: "owner_mailbox_full", retryAfterSeconds: 1 } });
            await refuse(route, await carrier(), 503, "owner_mailbox_full");
          } finally {
            await client.query("COMMIT");
            expect((await pending).status).toBe(200);
          }
        });
        await owner.request("/mailbox", { scope: owner.scope, bounds: null });

        await owner.sql("UPDATE clockgrove.timeline_partitions SET routing_epoch=7");
        expect(
          await owner.sql(
            "SELECT p.routing_epoch::text || '|' || s.clock_owner_generation::text FROM clockgrove.timeline_partitions p JOIN clockgrove.partition_states s USING (tenant_id, timeline_id, partition_id)",
          ),
        ).toBe("7|1");
        // §16 stale join assertion: one signed under the stale epoch 1 is refused and admits
        // nothing; the next join is signed under the current epoch 7 and admitted.
        await refuse(`/scene/internal?${query}`, {}, 409, "stale_authority_epoch");
        const admitted = await owner.upgrade(route, await carrier());
        expect([admitted.status, admitted.headers.get("sec-websocket-protocol")]).toEqual([
          101,
          SCENE_PROTOCOL,
        ]);
        const socket = admitted.webSocket;
        if (socket === null) throw new Error("native scene upgrade returned no socket");
        socket.accept();
        try {
          const canonicalScopeAndRevision = await owner.sql(
            `SELECT tenant_id || '|' || world_id || '|' || timeline_id || '|' || space_id || '|' || revision::text
             FROM clockgrove.partition_states WHERE tenant_id='${owner.scope.tenantId}'
             AND world_id='${owner.scope.worldId}' AND timeline_id='${owner.scope.timelineId}'
             AND space_id='${owner.scope.spaceId}'`,
          );
          // Capture before resume: its snapshot may arrive before the ack is sent.
          const recovered = Promise.withResolvers<unknown>();
          const following = Promise.withResolvers<unknown>();
          const afterSnapshot = Promise.withResolvers<unknown>();
          const pendingFrames = [recovered, following, afterSnapshot];
          socket.addEventListener("message", (event) => pendingFrames.shift()?.resolve(event.data));
          socket.send(encodeSceneConnectionControl(resume));
          expect(await recovered.promise).toBe(
            '{"protocolVersion":1,"type":"recovery","reason":"snapshot_required"}',
          );
          socket.send(
            '{"protocolVersion":1,"type":"ack","revision":"9007199254740993","connectionVersion":1}',
          );
          const unavailable =
            '{"protocolVersion":1,"type":"recovery","reason":"revision_unavailable"}';
          let unacknowledged = await following.promise;
          // Admission alone sends no snapshot; delivery may insert exactly one RW-0401 snapshot.
          if (unacknowledged !== unavailable) {
            if (typeof unacknowledged !== "string") throw new Error("expected a scene wire frame");
            const snapshot = decodeObserverSceneMessage(JSON.parse(unacknowledged));
            expect([snapshot.lane, snapshot.type]).toEqual(["projection", "snapshot"]);
            if (snapshot.type !== "snapshot") throw new Error("expected a resume snapshot");
            expect(snapshot.payload.privacyClass).toBe("public_scene");
            expect(
              [
                snapshot.tenantId,
                snapshot.worldId,
                snapshot.timelineId,
                snapshot.spaceId,
                snapshot.projectionRevision,
              ].join("|"),
            ).toBe(canonicalScopeAndRevision);
            // The observer decoder also checks payload/envelope scope and revision equality.
            unacknowledged = await afterSnapshot.promise;
          }
          expect(unacknowledged).toBe(unavailable);
          expect(await attachments()).toEqual([
            {
              principalId: "principal-runtime",
              presence: {
                id: "persona-runtime",
                spaceId: "beacon.hall",
                lastAction: expect.any(Number),
                status: "active",
                subscription: "none",
              },
              audience: {
                ...owner.scope,
                privacyClass: "public_scene",
                interest: NO_SCENE_INTEREST,
              },
              acknowledgedRevision: null,
              connectionVersion: 1,
              // The fixture's visitor policy gives a present persona the hall's perceptions.
              perceptionCursor: expect.any(String),
              // The join carries the ticket's Caller: a person, authenticated by an issuer's token.
              callerKind: "person",
              authentication: {
                method: "issuer-token",
                issuer: expect.any(String),
                authenticatedAt: expect.any(Number),
                expiresAt: expect.any(Number),
              },
            },
          ]);
          // The member's token earns no ticket once it expires, nor any token once its link is revoked.
          const expiredToken = await (await fixtureIssuer()).mint("local-subject", {
            issuedAt: Math.floor(owner.clock.now() / 1000) - 3600,
            expiresIn: 3599,
          });
          expect(await exchange(owner.scope, expiredToken)).toEqual({
            status: 401,
            body: { error: "authentication_refused", reason: "token-expired" },
          });
          const link = `issuer='${TEST_ISSUER}' AND subject='local-subject'`;
          const ticketBeforeRevocation = await carrier();
          await owner.sql(
            `UPDATE clockgrove_management.identity_links SET revoked_at=now() WHERE ${link}`,
          );
          expect(await exchange(owner.scope)).toEqual({
            status: 401,
            body: { error: "authentication_refused", reason: "unmapped-identity" },
          });
          // A ticket issued before the revocation is refused at the join: it re-maps the identity.
          const revokedJoin = await owner.upgrade(route, ticketBeforeRevocation);
          expect([revokedJoin.status, revokedJoin.webSocket, await revokedJoin.json()]).toEqual([
            401,
            null,
            { error: "authentication_refused", reason: "unmapped-identity" },
          ]);
          await owner.sql(
            `UPDATE clockgrove_management.identity_links SET revoked_at=NULL WHERE ${link}`,
          );

          const input = { schemaVersion: 1, ...owner.scope };
          const state = () => owner.request("/v1/runtime/runtime-state", input);
          await owner.sql(
            "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect')",
          );
          expect(await state()).toEqual({ status: 403, body: { error: "authorization_refused" } });
          await owner.sql(
            "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
          );
          const inspected = await state();
          expect(inspected.status).toBe(200);
          const view = decodeCanonicalNode(canonicalResponse(inspected.body)) as RuntimeStateView;
          expect(view.owner.value.connections).toEqual([
            { principalId: "principal-runtime", acknowledgedRevision: null, connectionVersion: 1 },
          ]);
          expect(
            await owner.sql(
              "SELECT string_agg(decision || '|' || reason_code, ',' ORDER BY access_id) FROM clockgrove.inspector_accesses WHERE subject='runtime-state'",
            ),
          ).toBe("deny|runtime-grant-missing,allow|served");
          // Fill the existing 300/hour audit bound (migration 0028) without 298 network requests.
          await owner.sql(`INSERT INTO clockgrove.inspector_accesses (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject)
          SELECT '${owner.scope.tenantId}','principal-runtime','${owner.scope.worldId}','${owner.scope.timelineId}','${owner.scope.spaceId}','allow','served','runtime-state' FROM generate_series(1,298)`);
          const limited = await state();
          expect(limited).toEqual({ status: 429, body: { error: "inspection_rate_limited" } });
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='runtime-state'",
            ),
          ).toBe("300");
        } finally {
          socket.close(1000, "finished");
        }
        await expect.poll(attachments).toEqual([]);
        for (const [wire, reason] of [
          [
            '{"protocolVersion":1,"type":"ack","revision":"-1","connectionVersion":1}',
            "malformed_control",
          ],
          [
            '{"protocolVersion":2,"type":"resume","lastAppliedRevision":null}',
            "unsupported_protocol",
          ],
        ] as const) {
          const response = await owner.upgrade(route, await carrier());
          expect(response.status).toBe(101);
          const invalid = response.webSocket;
          if (invalid === null) throw new Error("native scene upgrade returned no socket");
          invalid.accept();
          const notice = new Promise<unknown>((resolve) =>
            invalid.addEventListener("message", (event) => resolve(event.data), { once: true }),
          );
          try {
            invalid.send(wire);
            expect(await notice).toBe(
              JSON.stringify({ protocolVersion: 1, type: "disconnect", reason }),
            );
          } finally {
            invalid.close(1000, "finished");
          }
          await expect.poll(attachments).toEqual([]);
        }

        // A socket is delivered to until its token expires, then closed at its next delivery.
        const tokenExpiresAt = (Math.floor(owner.clock.now() / 1000) + 20) * 1000;
        const shortToken = await (await fixtureIssuer()).mint("local-subject", {
          issuedAt: tokenExpiresAt / 1000 - 20,
          expiresIn: 20,
        });
        const short = await exchange(owner.scope, shortToken);
        expect(short.status).toBe(200);
        const shortTicket = decodeConnectionTicket(short.body);
        // The token expires inside the ticket's 30 s, so both are measured to the same instant.
        expect(shortTicket.expiresAt).toBe(tokenExpiresAt);
        expect(shortTicket.authenticationExpiresInMs).toBe(shortTicket.expiresInMs);
        expect(shortTicket.authenticationExpiresInMs).toBeGreaterThan(0);
        expect(shortTicket.authenticationExpiresInMs).toBeLessThanOrEqual(20_000);
        const expiring = await owner.upgrade(route, {
          "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_TICKET_PREFIX}${shortTicket.ticket}`,
        });
        expect(expiring.status).toBe(101);
        const expiringSocket = expiring.webSocket;
        if (expiringSocket === null) throw new Error("native scene upgrade returned no socket");
        const frames: unknown[] = [];
        const closed = new Promise<[number | undefined, string | undefined]>((resolve) =>
          expiringSocket.addEventListener("close", ({ code, reason }) => resolve([code, reason]), {
            once: true,
          }),
        );
        expiringSocket.addEventListener("message", ({ data }) => frames.push(data));
        expiringSocket.accept();
        expiringSocket.send(encodeSceneConnectionControl(resume));
        await expect.poll(() => frames.length).toBe(2);
        expect(frames[0]).toBe(
          '{"protocolVersion":1,"type":"recovery","reason":"snapshot_required"}',
        );
        expect(decodeObserverSceneMessage(JSON.parse(String(frames[1]))).type).toBe("snapshot");
        await owner.clock.set(tokenExpiresAt);
        // The epoch moved above, so no command commits here: a resume is the next delivery.
        expiringSocket.send(encodeSceneConnectionControl(resume));
        expect(await closed).toEqual([1008, "authentication_expired"]);
        expect(frames.slice(2)).toEqual([
          '{"protocolVersion":1,"type":"disconnect","reason":"authentication_expired"}',
        ]);

        // A ban is world state: an open socket on a live token is closed at its next delivery, as the
        // membership read finds the banned row. A ban is also a revocation (world_memberships_ban_revokes).
        const liveToken = await (await fixtureIssuer()).mint("local-subject", {
          issuedAt: Math.floor(owner.clock.now() / 1000),
          expiresIn: 3600,
        });
        const live = await exchange(owner.scope, liveToken);
        expect(live.status).toBe(200);
        const banning = await owner.upgrade(route, {
          "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_TICKET_PREFIX}${decodeConnectionTicket(live.body).ticket}`,
        });
        expect(banning.status).toBe(101);
        const bannedSocket = banning.webSocket;
        if (bannedSocket === null) throw new Error("native scene upgrade returned no socket");
        const bannedFrames: unknown[] = [];
        const bannedClosed = new Promise<[number | undefined, string | undefined]>((resolve) =>
          bannedSocket.addEventListener("close", ({ code, reason }) => resolve([code, reason]), {
            once: true,
          }),
        );
        bannedSocket.addEventListener("message", ({ data }) => bannedFrames.push(data));
        bannedSocket.accept();
        bannedSocket.send(encodeSceneConnectionControl(resume));
        await expect.poll(() => bannedFrames.length).toBe(2);
        expect(decodeObserverSceneMessage(JSON.parse(String(bannedFrames[1]))).type).toBe(
          "snapshot",
        );
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET banned_at=now(), revoked_at=now() WHERE principal_id='principal-runtime'",
        );
        bannedSocket.send(encodeSceneConnectionControl(resume));
        expect(await bannedClosed).toEqual([1008, "unauthorized"]);
        expect(bannedFrames.slice(2)).toEqual([
          '{"protocolVersion":1,"type":"disconnect","reason":"unauthorized"}',
        ]);
        // The same live token earns no ticket either, whatever it carries.
        expect(await exchange(owner.scope, liveToken)).toEqual({
          status: 401,
          body: { error: "authentication_refused", reason: "membership-banned" },
        });
      });
    },
    120_000,
  );
});
