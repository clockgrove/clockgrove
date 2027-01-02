// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: An owner far from the database is reported and replaced by a nearer one: every act
//   before, during and after the move is decided once, also when the old owner dies in the middle of
//   it, and the old owner can never write again; a turn still being accepted keeps its actor
import { decodeCanonicalNode, type WorldCommandResult } from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  type CommandEnvelope,
  decodeConnectionTicket,
  decodeConversationSession,
  decodeOpaqueId,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "@clockgrove/contracts";
import {
  OwnerSeatTakenError,
  PostgreSqlClockAdmissionReader,
  PostgreSqlOwnerPlacements,
} from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";
import type { RuntimeStateView } from "../src/inspector.js";
import { runtimeRouteName } from "../src/routing.js";
import type { RuntimeScope } from "../src/types.js";
import {
  advanceCommand,
  commandCounts,
  kernelModel,
  pureStep,
  stateHash,
  truthOf,
} from "./world-fixture.js";
import {
  canonicalResponse,
  HELD_PLACE_WRITES,
  holdNextPlaceWrite,
  isNativeWorldOwnerChild,
  type NativeResponse,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  untilFact,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/owner-replacement.postgres.test.ts";
const ACTOR = "fixture.keeper";
const PLACE = "moves a place's owner while people act in it, ";
const ENDINGS = ["in good order", "killed right after the commit"] as const;
const OTHERS = "moves a world's and an actor's owner by the same rule";
// The first owner of every route says it is 80 ms away; every later one measures itself.
process.env.NATIVE_OWNER_DISTANCES = "on";
// A new owner settles the rules left to it, at its own time; the pure kernel's values have none.
process.env.NATIVE_RULE_EXECUTION = "off";

const prepare = async (fixture: Parameters<typeof truthOf>[0]) => {
  await truthOf(fixture)(
    `UPDATE clockgrove.world_memberships
        SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe',
              'runtime:world-command','runtime:world-inspect','runtime:world-operate'])),
            privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'
      WHERE principal_id = 'principal-runtime'`,
  );
};
const operator = (owner: NativeWorldOwner) => ({
  replace: (route: string) =>
    owner.request("/v1/runtime/actions", {
      schemaVersion: 1,
      ...owner.scope,
      action: "replace-owner",
      messageId: route,
    }),
  state: async () =>
    decodeCanonicalNode(
      canonicalResponse(
        (await owner.request("/v1/runtime/runtime-state", { schemaVersion: 1, ...owner.scope }))
          .body,
      ),
    ) as RuntimeStateView,
});
const byText = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));
const seatOf = (owner: NativeWorldOwner, route: string) =>
  owner.sql(
    `SELECT coalesce(seat::text, 'first') FROM clockgrove.owner_placements WHERE route_name = '${route}'`,
  );
const actions = (owner: NativeWorldOwner) =>
  owner.sql(
    `SELECT string_agg(reason_code, ',' ORDER BY action_id) FROM clockgrove.runtime_operator_actions
      WHERE action = 'replace-owner'`,
  );

describe("an owner far from its database (issue 2072)", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns the native processes and disposable PostgreSQL",
    async () => {
      await Promise.all([
        ...ENDINGS.map((ending) =>
          runNativeWorldOwnerProcess(FILE, "fixture", { prepare, testNamePattern: PLACE + ending }),
        ),
        runNativeWorldOwnerProcess(FILE, "fixture/reference", {
          prepare,
          testNamePattern: OTHERS,
        }),
      ]);
    },
    240_000,
  );

  it.skipIf(!isNativeWorldOwnerChild()).each(ENDINGS)(
    `${PLACE}%s`,
    async (ending) => {
      await withNativeWorldOwner(async (owner) => {
        const { world, sql } = owner;
        const scope = owner.scope as RuntimeScope;
        const route = await runtimeRouteName("space", scope);
        const { replace, state } = operator(owner);
        const query = new URLSearchParams(owner.scope);
        const value = (response: NativeResponse) =>
          (decodeCanonicalNode(canonicalResponse(response.body)) as WorldCommandResult).value;
        const model = kernelModel(world);
        let time: bigint = world.birth.state.simulationTime;
        const act = async (key: string) => {
          time += 60_000n;
          const command = advanceCommand(world, key, time, null);
          const pure = pureStep(world, model, command);
          const want = {
            status: "committed",
            revision: model.state.revision.toString(),
            simulationTime: model.state.simulationTime.toString(),
            complete: pure.complete,
            eventCount: pure.events.length,
            stateHash: await stateHash(model.state),
          };
          return { command, want, counts: `1|1|${pure.events.length}` };
        };
        const answers = async (
          sent: Promise<NativeResponse>,
          { want }: { readonly want: object },
        ) => {
          const response = await sent;
          expect({ status: response.status, value: value(response) }).toEqual({
            status: 200,
            value: want,
          });
        };

        const before = await act("before");
        await answers(owner.submit(before.command), before);

        // It says itself how far it is: in the operator's view, and as one alert.
        await waitForOwnerSql(
          sql,
          `SELECT colo || '|' || round_trip_ms FROM clockgrove.owner_placements WHERE route_name = '${route}'`,
          "DFW|80",
        );
        const far = (await state()).owners.value.find((placed) => placed.route === route);
        expect(far).toMatchObject({
          kind: "space",
          subjectId: scope.spaceId,
          seat: null,
          colo: "DFW",
          roundTripMs: 80,
          distance: "far",
        });
        const alerts = () =>
          owner
            .logs()
            .filter((log) => log.includes("owner_far_from_database") && log.includes(route));
        await untilFact(() => alerts().length > 0, 10_000);
        expect(alerts().at(-1)).toContain("roundTripMs: 80");
        expect(alerts().at(-1)).toContain("colo: 'DFW'");

        const ticket = decodeConnectionTicket(
          (await owner.request(CONNECTION_TICKET_ROUTE, owner.scope)).body,
        ).ticket;
        const { webSocket: socket } = await owner.upgrade(`/v1/projection?${query}`, {
          "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_TICKET_PREFIX}${ticket}`,
        });
        if (!socket) throw new Error("expected native scene socket");
        const heard: string[] = [];
        socket.addEventListener("message", ({ data }) => heard.push(String(data)));
        const closed = new Promise<number>((resolve) =>
          socket.addEventListener("close", ({ code }) => resolve(code)),
        );
        socket.accept();
        socket.send(
          encodeSceneConnectionControl({
            protocolVersion: 1,
            type: "resume",
            lastAppliedRevision: null,
          }),
        );
        await untilFact(() => heard.length > 0, 10_000);

        const generation = BigInt(
          await sql("SELECT clock_owner_generation FROM clockgrove.partition_states"),
        );
        const during = await act("during");
        const behind = await act("behind");
        if (ending !== "in good order") {
          await owner.request(`/scene/place-kill?${query}&stage=hand-over`, null);
          // The owner dies with its answer, but the move and its audit row are one transaction.
          expect((await replace(route)).status).toBe(200);
          await answers(owner.submit(during.command), during);
          await answers(owner.submit(behind.command), behind);
        } else {
          // One act's write is held open, the hand-over waits behind it, and one more act behind that.
          await sql(holdNextPlaceWrite("move_held", 4));
          const writing = owner.submit(during.command);
          await waitForOwnerSql(sql, HELD_PLACE_WRITES, "1");
          // Two operators ask at once: each has measured the far owner before either move is made.
          const replacing = [replace(route), replace(route)];
          await untilFact(async () => {
            const { depth } = (await owner.request(`/scene/place-held?${query}`, null)).body as {
              depth: number;
            };
            return depth >= 2;
          }, 10_000);
          const waiting = owner.submit(behind.command);
          await answers(writing, during);
          // The second was planned for the owner that is gone, and doesn't move the near one.
          expect((await Promise.all(replacing)).map(({ body }) => body).sort(byText)).toEqual([
            { action: "replace-owner", messageId: route, outcome: "replaced" },
            { error: "owner_busy" },
          ]);
          await answers(waiting, behind);
        }
        const after = await act("after");
        await answers(owner.submit(after.command), after);

        const seat = await seatOf(owner, route);
        expect(seat).toMatch(/^[0-9a-f-]{36}$/u);
        for (const sent of [before, during, behind, after]) {
          // A client that never heard the answer asks again, and gets the first one.
          await answers(owner.submit(sent.command), sent);
          expect(await commandCounts(sql, sent.command.commandId)).toBe(sent.counts);
        }
        expect(await sql("SELECT state_hash FROM clockgrove.partition_states")).toBe(
          await stateHash(model.state),
        );

        // The people there are sent on to the new owner, whose clock is set.
        // A killed owner's sockets just drop.
        expect(await closed).toBe(ending === "in good order" ? 1012 : 1006);
        if (ending === "in good order") expect(heard.at(-1)).toContain("runtime_restarted");
        const moved = await state();
        expect(moved.owner.value.alarm.generation).toBe(moved.clock.value.ownerGeneration);
        expect(moved.clock.value.ownerGeneration).toBeGreaterThan(generation + 1n);
        expect(moved.owners.value.find((placed) => placed.route === route)).toMatchObject({
          seat,
          colo: "SEA",
          distance: "near",
        });

        // However late an incarnation of the old owner wakes, it can't claim the place again, and
        // the generation it held writes nothing.
        const authorization = {
          tenantId: scope.tenantId,
          principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
          privacyCeiling: { version: 1 as const, allowedCategories: [] },
        };
        await owner.withSqlClient(async (client) => {
          const admissions = new PostgreSqlClockAdmissionReader(client);
          const current = await admissions.ownerGeneration(authorization, scope);
          await expect(
            admissions.claimOwner(authorization, scope, "old-owner", current, {
              route,
              seat: null,
            }),
          ).rejects.toEqual(new OwnerSeatTakenError(route, seat));
          await expect(
            new PostgreSqlOwnerPlacements(client).handOver(
              authorization,
              { scope, kind: "space", route, subjectId: scope.spaceId, seat: null },
              { ownerId: "old-owner", generation },
              {
                next: crypto.randomUUID(),
                measurement: { colo: "SEA", roundTripMs: 1 },
                operator: authorization,
                spaceId: scope.spaceId,
              },
            ),
          ).rejects.toThrow(/owner-generation revision conflict/u);
          expect(await admissions.ownerGeneration(authorization, scope)).toBe(current);
        });

        // A near owner stays, and so does one that the scope doesn't have.
        expect(await replace(route)).toEqual({
          status: 409,
          body: { error: "owner_already_near" },
        });
        expect(await replace("v1-space-unknown")).toEqual({
          status: 404,
          body: { error: "owner_not_found" },
        });
        expect(await actions(owner)).toBe(
          `replaced,${ending === "in good order" ? "busy," : ""}already-near,not-found`,
        );
      });
    },
    180_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    OTHERS,
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { world, sql } = owner;
        const scope = owner.scope as RuntimeScope;
        const { replace, state } = operator(owner);
        const routes = {
          world: await runtimeRouteName("world", scope),
          actor: await runtimeRouteName("actor-agent", scope, decodeOpaqueId(ACTOR, "SubjectId")),
        };
        const created = await owner.request("/v1/runtime/conversations/create", {
          version: 1,
          ...owner.scope,
          actorId: ACTOR,
        });
        const sessionId = decodeConversationSession(created.body).sessionId;
        const configured = await owner.request("/v1/runtime/activations/configure", {
          version: 1,
          scope: owner.scope,
          actorId: ACTOR,
          configuration: {
            id: "journal",
            sessionId,
            kind: "subscription",
            eventType: "ClockPolicyChanged",
            nextWakeAt: null,
            intervalMs: null,
            input: "Consider the changed world",
            priority: 1,
            enabled: true,
            compiledRoutine: "noop",
          },
          policy: { allowModel: false, modelBudget: 0, budgetPeriodMs: 86_400_000 },
        });
        expect(configured.status, JSON.stringify(configured.body)).toBe(200);
        const clock = (key: string, type: string): CommandEnvelope<string, unknown> => ({
          ...advanceCommand(world, key, 0n, null),
          type,
          payload: { schemaVersion: 1 },
        });
        expect((await owner.submit(clock("others-pause", "PauseWorld"))).status).toBe(200);
        const woken = (key: string) =>
          waitForOwnerSql(
            sql,
            `SELECT count(*) FROM clockgrove.actor_activations
              WHERE evidence LIKE 'journal:${key}:%'`,
            "1",
          );
        await woken("others-pause");
        // No command goes through the world's owner, which so has nothing to measure itself for.
        await waitForOwnerSql(
          sql,
          `SELECT count(*) FROM clockgrove.owner_placements
            WHERE round_trip_ms = 80 AND route_name IN ('${routes.world}', '${routes.actor}')`,
          "1",
        );
        expect(
          (await state()).owners.value
            .filter(({ distance }) => distance === "far")
            .map(({ kind }) => kind)
            .sort(),
        ).toEqual(["actor-agent", "space"]);

        // A turn still being accepted: its stream has begun, and it is in no fiber yet.
        await sql(`CREATE FUNCTION public.hold_turn() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(3); RETURN NEW; END $$;
          CREATE TRIGGER hold_turn BEFORE INSERT ON clockgrove.conversation_turn_fibers FOR EACH ROW
            WHEN (NEW.message_id = 'held-turn') EXECUTE FUNCTION public.hold_turn()`);
        const talking = owner.request("/v1/runtime/talk", {
          version: 1,
          ...owner.scope,
          sessionId,
          messageId: "held-turn",
          text: "How many acorns?",
        });
        await waitForOwnerSql(sql, HELD_PLACE_WRITES, "1");
        expect(await replace(routes.actor)).toEqual({ status: 409, body: { error: "owner_busy" } });
        expect((await talking).status).toBe(200);
        expect(
          await sql(
            "SELECT attempt FROM clockgrove.conversation_turn_fibers WHERE message_id = 'held-turn'",
          ),
        ).toBe("1");

        for (const route of Object.values(routes)) {
          const response = await replace(route);
          expect({ route, ...response }).toEqual({
            route,
            status: 200,
            body: { action: "replace-owner", messageId: route, outcome: "replaced" },
          });
          expect(await seatOf(owner, route)).toMatch(/^[0-9a-f-]{36}$/u);
        }
        // The next command's event wakes the actor's new owner, which was told whom to wake for: once.
        expect((await owner.submit(clock("others-resume", "ResumeWorld"))).status).toBe(200);
        await woken("others-resume");
        expect(await commandCounts(sql, "others-resume")).toBe(
          await commandCounts(sql, "others-pause"),
        );
        expect(await actions(owner)).toBe("busy,replaced,replaced");
      });
    },
    180_000,
  );
});
