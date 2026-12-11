import { decodeConversationSession } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/activations.journey.postgres.test.ts";
const MEMBER = "local-reader-session";
const ACTOR = "fixture.keeper";
/**
 * The journal page one activation check reads (`ACTIVATION_EVENT_PAGE`, 64 in production): small
 * enough that a threshold's cursor reaches the day's crossings over more than one page.
 */
const PAGE = 32;
process.env.ACTIVATION_EVENT_PAGE = String(PAGE);
const DAY = 86_400_000;

it.skipIf(isNativeWorldOwnerChild())(
  "owns proactive PostgreSQL and native runtime",
  async () => {
    // The reference pack with its needs near their thresholds (issue 630): one simulated day carries
    // the needs crossings below in tens of events.
    await runNativeWorldOwnerProcess(FILE, "fixture/reference+near-needs", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
            SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe', 'runtime:world-command'])),
                privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
        );
      },
    });
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "coalesces causal and heartbeat wakes, suppresses no-ops, defers budgets and recovers an alarm turn",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const failure = (body: unknown) =>
        [
          JSON.stringify(body),
          ...owner.logs().filter((log) => log.includes("level: 'error'")),
        ].join("\n");
      const post = async (op: string, fields: object = {}) => {
        const response = await owner.request(
          `/v1/runtime/activations/${op}`,
          {
            version: 1,
            scope: owner.scope,
            actorId: ACTOR,
            ...fields,
          },
          MEMBER,
        );
        // Issues 999 and 1038: a rare 500 here left no trace, so a failure carries the answer and
        // the owner's error logs.
        expect(response.status, failure(response.body)).toBe(200);
        return response.body as Record<string, unknown>;
      };
      const agent = async (fields: object) => {
        const response = await owner.request(
          "/actor-agent",
          { version: 1, scope: owner.scope, actorId: ACTOR, ...fields },
          MEMBER,
        );
        expect(response.status).toBe(200);
        return response.body;
      };
      /** Each journal page the actor's checks read, as the owner saw it: its size, `+` with more after. */
      const pages = async (actorId: string) =>
        (await agent({ actorId, op: "event-pages" })) as string[];
      /**
       * Marks the actors' reads so far. Its result passes the one-second check a configuration arms
       * on the test's clock, with no real wait, and returns once each actor has read the journal
       * again: an event committed after it commits after their first check.
       */
      const checksOf = async (actorIds: readonly string[]) => {
        const read = await Promise.all(
          actorIds.map(async (id) => (await pages(id)).length),
        );
        return async () => {
          await owner.clock.advance(1_000);
          for (const [i, id] of actorIds.entries())
            await expect
              .poll(async () => (await pages(id)).length)
              .toBeGreaterThan(read[i] ?? 0);
        };
      };
      const created = await owner.request(
        "/v1/runtime/conversations/create",
        {
          version: 1,
          ...owner.scope,
          actorId: ACTOR,
        },
        MEMBER,
      );
      expect(created.status).toBe(200);
      const sessionId = decodeConversationSession(created.body).sessionId;
      const configuration = (
        id: string,
        kind: string,
        fields: object = {},
      ) => ({
        id,
        sessionId,
        kind,
        nextWakeAt: null,
        intervalMs: null,
        input: "Consider the changed world",
        priority: 1,
        enabled: true,
        compiledRoutine: "escalate",
        ...fields,
      });
      const configure = (
        id: string,
        kind: string,
        fields: object = {},
        modelBudget = 10,
        allowModel = true,
      ) =>
        post("configure", {
          configuration: configuration(id, kind, fields),
          policy: { allowModel, modelBudget },
        });
      const refusal = async (fields: object, token = MEMBER) =>
        (
          await owner.request(
            "/v1/runtime/activations/configure",
            { version: 1, scope: owner.scope, actorId: ACTOR, ...fields },
            token,
          )
        ).body;
      const wake = (
        configurationId: string,
        causalRoot: string,
        reason: object,
      ) =>
        post("wake", {
          wake: {
            configurationId,
            causalRoot,
            reason,
            evidence: `evidence:${causalRoot}`,
          },
        });
      const counts = () =>
        owner.sql(
          `SELECT (SELECT count(*) FROM clockgrove.actor_activations)
          || '/' || (SELECT count(*) FROM clockgrove.conversation_turn_fibers)
          || '/' || (SELECT count(*) FROM clockgrove.conversation_messages)`,
        );
      const policy = { allowModel: true, modelBudget: 10 };
      expect(
        await refusal(
          {
            configuration: configuration("outsider", "heartbeat", {
              input: "unauthorized",
            }),
            policy,
          },
          "outsider-session-token",
        ),
      ).toEqual({ error: "authorization_refused" });
      // A need is named only on a threshold, and only as hunger or thirst.
      for (const [kind, need] of [
        ["subscription", "hunger"],
        ["threshold", "sleep"],
      ] as const)
        expect(
          await refusal({
            configuration: configuration(`need-${kind}`, kind, { need }),
            policy,
          }),
        ).toEqual({ error: "invalid_inspection_request" });
      expect(await counts()).toBe("0/0/0");
      await configure("rain", "subscription", { eventType: "rain.started" });
      // Only a perceived rain wakes it: the fixture world records the keeper's perceptions (issue 484).
      await configure("perceived-rain", "perception", {
        eventType: "rain.started",
      });
      const [rain, perceived] = await Promise.all([
        wake("rain", "rain-root", {
          kind: "subscription",
          subscriptionId: "rain",
          eventId: "rain-event",
        }),
        wake("perceived-rain", "rain-root", {
          kind: "perception",
          perceptionId: "rain-perception",
        }),
      ]);
      expect(rain.activationId).toBe(perceived.activationId);
      expect(rain.causalRoot).toBe("rain-root");
      expect(await counts()).toBe("1/1/2");
      // A duplicate perception wake is the same activation, never a second turn or model call.
      const perceivedAgain = await wake("perceived-rain", "rain-root", {
        kind: "perception",
        perceptionId: "rain-perception",
      });
      expect(perceivedAgain.activationId).toBe(perceived.activationId);
      expect(await counts()).toBe("1/1/2");
      expect(await agent({ op: "model-calls" })).toBe(1);
      expect(
        await owner.sql(
          `SELECT principal_id || '/' || causal_root || '/' || evidence
           FROM clockgrove.actor_activations`,
        ),
      ).toBe("principal-runtime/rain-root/evidence:rain-root");

      await configure("pulse", "heartbeat");
      await agent({ op: "fault", phase: "hold:context_ready" });
      const firstPulse = wake("pulse", "pulse-root", {
        kind: "heartbeat",
        heartbeatId: "pulse",
      });
      await expect
        .poll(() =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE phase = 'context_ready'`,
          ),
        )
        .toBe("1");
      const secondPulse = wake("pulse", "another-pulse-root", {
        kind: "heartbeat",
        heartbeatId: "pulse",
      });
      const duplicatePulse = wake("pulse", "pulse-root", {
        kind: "heartbeat",
        heartbeatId: "pulse",
      });
      await expect
        .poll(() =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.actor_activations WHERE configuration_id = 'pulse'`,
          ),
        )
        .toBe("2");
      await agent({ op: "fault", phase: null });
      await agent({ op: "release" });
      const [pulse, concurrent, repeated] = await Promise.all([
        firstPulse,
        secondPulse,
        duplicatePulse,
      ]);
      expect([concurrent.activationId, repeated.activationId]).toEqual([
        pulse.activationId,
        pulse.activationId,
      ]);
      expect(await counts()).toBe("3/2/4");
      expect(await agent({ op: "model-calls" })).toBe(2);
      expect(
        await owner.sql(
          `SELECT reason::text FROM clockgrove.actor_activations WHERE causal_root = 'pulse-root'`,
        ),
      ).toBe('{"kind": "heartbeat", "heartbeatId": "pulse"}');

      await configure("idle", "heartbeat", {
        input: "",
        compiledRoutine: "noop",
      });
      const idle = await wake("idle", "idle-root", {
        kind: "heartbeat",
        heartbeatId: "idle",
      });
      expect(idle).toMatchObject({
        status: "noop",
        outcome: "compiled_noop",
        causalRoot: "idle-root",
      });
      const idleAgain = await wake("idle", "idle-root", {
        kind: "heartbeat",
        heartbeatId: "idle",
      });
      expect(idleAgain.activationId).toBe(idle.activationId);
      expect(await counts()).toBe("4/2/4");
      expect(await agent({ op: "model-calls" })).toBe(2);

      await configure("policy", "threshold", {}, 10, false);
      expect(
        await wake("policy", "policy-root", {
          kind: "threshold",
          conditionId: "policy",
        }),
      ).toMatchObject({ status: "deferred", outcome: "policy_denied" });
      expect(await counts()).toBe("5/2/4");
      expect(await agent({ op: "model-calls" })).toBe(2);

      await configure("policy", "threshold", { enabled: false }, 10, false);

      const due = owner.clock.now() + 60_000;
      await configure("blocked", "scheduled_intention", { nextWakeAt: due }, 2);
      const blocked = await wake("blocked", "budget-root", {
        kind: "scheduled_intention",
        scheduleId: "blocked",
      });
      expect(blocked).toMatchObject({
        status: "deferred",
        outcome: "budget_exhausted",
      });
      expect(await counts()).toBe("6/2/4");
      expect(await agent({ op: "model-calls" })).toBe(2);
      const inspection = await post("inspect");
      expect(inspection.modelCallsReserved).toBe(2);
      expect(inspection.nextWakeAt).toBe(due);
      expect(inspection.activations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            causalRoot: "budget-root",
            status: "deferred",
            outcome: "budget_exhausted",
          }),
        ]),
      );

      // A callback that read its inspection before the daily configuration committed must not
      // cancel the daily wake (issue 80): its last arming is held across that commit. The hold is
      // released once both configure armings are requested and only the held one is inside the
      // arming section. With the section, both still wait for it; without it (before PR #90), both
      // have planned, and the released callback then plans last from its stale inspection.
      const { configured } = (await agent({ op: "arming" })) as {
        configured: number;
      };
      await agent({ op: "fault", phase: "hold:activation-planning" });
      const unblocked = configure(
        "blocked",
        "scheduled_intention",
        { enabled: false },
        10,
      );
      await expect
        .poll(() => agent({ op: "arming" }))
        .toMatchObject({ held: true });
      await agent({ op: "fault", phase: "proposal_validating" });
      const dailyDue = owner.clock.now() + 5_000;
      const daily = configure("daily", "scheduled_intention", {
        nextWakeAt: dailyDue,
        intervalMs: 86_400_000,
        input: "Check the daily intention",
      });
      await expect
        .poll(() => agent({ op: "arming" }))
        .toEqual({ held: true, configured: configured + 2, running: 1 });
      await agent({ op: "release" });
      await Promise.all([unblocked, daily]);
      await owner.sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
        SELECT tenant_id,'principal-outsider' FROM clockgrove.tenant_principals WHERE principal_id='principal-runtime';
        INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','observer-membership',
          'observer-persona',roles,ARRAY['runtime:world-observe'],privacy_ceiling,committed_at
        FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
      const observer = await owner.request(
        "/v1/runtime/activations/inspect",
        { version: 1, scope: owner.scope, actorId: ACTOR },
        "outsider-session-token",
      );
      expect(observer.status).toBe(200);
      expect(observer.body).toMatchObject({
        configurations: [],
        activations: [],
        nextWakeAt: null,
      });
      // Only SQL observes the autonomous alarm: no client call drains or recovers due work. The
      // daily wake falls due on the test's clock, with no real wait. The fault ends the incarnation
      // at `proposal_validating`; the successor alarm the owner persisted before the turn recovers
      // it, and that alarm (floored to a whole second by the SDK) can fire within milliseconds of the
      // crash, so the crash is read from the durable runs, not the phase. The poll's 30 s ends
      // before a quiet poll one minute out, so the wake keeps its due time.
      await owner.clock.advance(Math.max(0, dailyDue - owner.clock.now()));
      await expect
        .poll(() =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.actor_activations
          WHERE configuration_id = 'daily' AND status = 'completed'`,
          ),
        )
        .toBe("1");
      expect(await counts()).toBe("7/3/6");
      expect(await agent({ op: "model-calls" })).toBe(3);
      expect(
        await owner.sql(
          `SELECT f.phase || '/' || f.attempt || '/' || (a.reason->>'kind')
           FROM clockgrove.actor_activations a
           JOIN clockgrove.conversation_turn_fibers f
             ON f.tenant_id = a.tenant_id AND f.session_id = a.session_id AND f.message_id = a.message_id
          WHERE a.configuration_id = 'daily'`,
        ),
      ).toBe("completed/2/scheduled_intention");
      // The first attempt answered and was lost before commit; the second committed that answer.
      expect(
        await owner.sql(
          `SELECT string_agg(r.status || '/' || coalesce(r.outcome_code, '-') || '/' || s.kinds, ' '
             ORDER BY r.started_at)
           FROM clockgrove.actor_activations a
           JOIN clockgrove.agent_runs r
             ON r.tenant_id = a.tenant_id AND r.session_id = a.session_id
            AND r.input_message_id = a.message_id
           CROSS JOIN LATERAL (SELECT string_agg(kind, ',' ORDER BY step) AS kinds
             FROM clockgrove.run_steps WHERE tenant_id = r.tenant_id AND run_id = r.run_id) s
          WHERE a.configuration_id = 'daily'`,
        ),
      ).toBe(
        "abandoned/owner_lost/context_retrieval,model_attempt completed/-/context_retrieval,model_attempt,commit",
      );
      const scheduled = await post("inspect");
      expect(scheduled.configurations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "daily", intervalMs: 86_400_000 }),
        ]),
      );
      expect(scheduled.nextWakeAt).toBe(dailyDue + 86_400_000);
      const journalChecked = await checksOf([ACTOR]);
      await configure("journal", "subscription", {
        eventType: "ClockPolicyChanged",
        compiledRoutine: "noop",
      });
      // A threshold is the actor's own (issue 354): the same event, whose subject is not the actor,
      // wakes the subscription and never the threshold.
      await configure("own-only", "threshold", {
        eventType: "ClockPolicyChanged",
        compiledRoutine: "noop",
      });
      // The event commits after the subscription's first check: its commit hint wakes the actor.
      await journalChecked();
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "subscription-change", 0n, null),
            type: "PauseWorld",
            payload: { schemaVersion: 1 },
          })
        ).status,
      ).toBe(200);
      await expect
        .poll(() =>
          owner.sql(
            `SELECT reason::text || '/' || evidence || '/' || status
           FROM clockgrove.actor_activations WHERE configuration_id = 'journal'`,
          ),
        )
        .toBe(
          '{"kind": "subscription", "eventId": "subscription-change:event:0", "subscriptionId": "journal"}/journal:subscription-change:event:0/noop',
        );
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.actor_activations WHERE configuration_id = 'own-only'",
        ),
      ).toBe("0");
      expect(await counts()).toBe("8/3/6");
      expect(await agent({ op: "model-calls" })).toBe(3);

      // Policies are private to their principal (issue 129). Another commanding participant's
      // wake reads no policy and is refused: the policy owner's due wakes stay armed and fire.
      await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = array_append(grants, 'runtime:world-command')
        WHERE principal_id = 'principal-outsider'`);
      const errandDue = owner.clock.now() + 10_000;
      await configure("errand", "scheduled_intention", {
        nextWakeAt: errandDue,
        compiledRoutine: "noop",
      });
      await configure("tick", "heartbeat", {
        nextWakeAt: errandDue,
        compiledRoutine: "noop",
      });
      const armed = `principal-runtime@${errandDue}`;
      await expect.poll(() => agent({ op: "alarms" })).toContain(armed);
      const blind = await owner.request(
        "/v1/runtime/activations/wake",
        {
          version: 1,
          scope: owner.scope,
          actorId: ACTOR,
          wake: {
            configurationId: "errand",
            causalRoot: "blind-root",
            reason: { kind: "scheduled_intention", scheduleId: "errand" },
            evidence: "evidence:blind-root",
          },
        },
        "outsider-session-token",
      );
      expect(blind.status).toBe(404);
      expect(await agent({ op: "alarms" })).toContain(armed);
      // The due time passes on the test's clock, with no real wait.
      await owner.clock.advance(Math.max(0, errandDue - owner.clock.now()));
      await expect
        .poll(() =>
          owner.sql(
            `SELECT string_agg(principal_id || '/' || (reason->>'kind') || '/' || status, ' '
               ORDER BY configuration_id)
             FROM clockgrove.actor_activations WHERE configuration_id IN ('errand', 'tick')`,
          ),
        )
        .toBe(
          "principal-runtime/scheduled_intention/noop principal-runtime/heartbeat/noop",
        );

      // A failed hint pass is logged, and a commit during it asks for one more pass, which hints
      // the failed pass's event types too (issue 130). The first subscriber read waits until that
      // commit, whose events no subscription names, has asked, and then fails transiently.
      const retryChecked = await checksOf([ACTOR]);
      await configure("retry", "subscription", {
        eventType: "ClockPolicyChanged",
        compiledRoutine: "noop",
      });
      await retryChecked();
      const subscribers =
        "clockgrove.activation_event_subscribers(text,text,text,text[])";
      await owner.sql(`CREATE TABLE clockgrove.hint_release (released boolean);
        CREATE SEQUENCE clockgrove.hint_reads;
        ALTER FUNCTION ${subscribers} RENAME TO hint_subscribers;
        CREATE FUNCTION clockgrove.activation_event_subscribers(t text, w text, tl text, types text[])
        RETURNS TABLE (actor_id text, space_id text) LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          IF nextval('clockgrove.hint_reads') = 1 THEN
            WHILE NOT EXISTS (SELECT 1 FROM clockgrove.hint_release) LOOP
              PERFORM pg_sleep(0.01);
            END LOOP;
            RAISE EXCEPTION USING ERRCODE = '40001';
          END IF;
          RETURN QUERY SELECT * FROM clockgrove.hint_subscribers(t, w, tl, types);
        END $$;
        GRANT EXECUTE ON FUNCTION ${subscribers} TO clockgrove_runtime`);
      const paused = BigInt(
        await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"),
      );
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "hint-failed", 0n, null),
            type: "PauseWorld",
            payload: { schemaVersion: 1 },
          })
        ).status,
      ).toBe(200);
      await expect
        .poll(() =>
          owner.sql("SELECT is_called::text FROM clockgrove.hint_reads"),
        )
        .toBe("true");
      // A command answers only after its post-commit hint is scheduled.
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "hint-retry", paused + 1_000n, null),
          )
        ).status,
      ).toBe(200);
      await owner.sql("INSERT INTO clockgrove.hint_release VALUES (true)");
      await expect
        .poll(() =>
          owner.sql(
            `SELECT reason->>'eventId' || '/' || status
           FROM clockgrove.actor_activations WHERE configuration_id = 'retry'`,
          ),
        )
        .toBe("hint-failed:event:0/noop");
      await owner.sql(`DROP FUNCTION ${subscribers};
        ALTER FUNCTION clockgrove.hint_subscribers(text,text,text,text[])
          RENAME TO activation_event_subscribers;
        DROP TABLE clockgrove.hint_release; DROP SEQUENCE clockgrove.hint_reads`);
      expect(
        owner
          .logs()
          .filter((log) => log.includes("activation_hint_failed"))
          .map((log) =>
            log
              .match(/failureClass: '(\w+)'.*disposition: '([\w-]+)'/su)
              ?.slice(1),
          ),
      ).toEqual([["transient", "recovered-by-poll"]]);

      await configure("recheck", "heartbeat", {}, 3);
      const recheckReason = { kind: "heartbeat", heartbeatId: "recheck" };
      expect(
        await wake("recheck", "recheck-root", recheckReason),
      ).toMatchObject({
        status: "deferred",
        outcome: "budget_exhausted",
      });
      await configure("recheck", "heartbeat", {}, 3, false);
      expect(
        await wake("recheck", "recheck-root", recheckReason),
      ).toMatchObject({
        status: "deferred",
        outcome: "policy_denied",
      });
      await configure("recheck", "heartbeat", { compiledRoutine: "noop" });
      expect(
        await wake("recheck", "recheck-root", recheckReason),
      ).toMatchObject({
        status: "noop",
        outcome: "compiled_noop",
      });
      expect((await post("inspect")).configurations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "recheck",
            enabled: false,
            nextWakeAt: null,
          }),
        ]),
      );

      await configure("gate", "scheduled_intention");
      await agent({ op: "fault", phase: "hold:context_ready" });
      const gated = wake("gate", "gate-root", {
        kind: "scheduled_intention",
        scheduleId: "gate",
      });
      await expect
        .poll(() =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE phase='context_ready'`,
          ),
        )
        .toBe("1");
      await configure("gate", "scheduled_intention", {
        compiledRoutine: "noop",
        nextWakeAt: owner.clock.now() + 60_000,
      });
      await agent({ op: "fault", phase: null });
      await agent({ op: "release" });
      await gated;
      expect(
        await owner.sql(
          `SELECT status || '/' || outcome FROM clockgrove.actor_activations WHERE causal_root='gate-root'`,
        ),
      ).toBe("noop/compiled_noop");
      expect((await post("inspect")).configurations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "gate",
            enabled: false,
            nextWakeAt: null,
          }),
        ]),
      );
      expect(await agent({ op: "model-calls" })).toBe(3);

      // The companion's movement, in the same space, does not wake Keeper's threshold; Keeper's own
      // does, once. A threshold that names a need matches only a crossing of that need, so Keeper's
      // own movement, which carries none, never wakes it.
      const thresholdsChecked = await checksOf([
        ACTOR,
        "fixture.companion",
        "fixture.dependent",
      ]);
      await configure("own-move", "threshold", {
        eventType: "movement.started",
        compiledRoutine: "noop",
      });
      await configure("own-move-hunger", "threshold", {
        eventType: "movement.started",
        need: "hunger",
        compiledRoutine: "noop",
      });
      // The needs thresholds the day's crossings test below, configured behind the same wait.
      const threshold = async (actorId: string, id: string, need: string) => {
        const opened = await owner.request(
          "/v1/runtime/conversations/create",
          { version: 1, ...owner.scope, actorId },
          MEMBER,
        );
        expect(opened.status).toBe(200);
        await post("configure", {
          actorId,
          configuration: configuration(id, "threshold", {
            sessionId: decodeConversationSession(opened.body).sessionId,
            eventType: "needs.threshold-crossed",
            need,
            compiledRoutine: "noop",
          }),
          policy,
        });
      };
      await threshold("fixture.companion", "companion-hunger", "hunger");
      await threshold("fixture.dependent", "dependent-thirst", "thirst");
      await threshold("fixture.dependent", "dependent-hunger", "hunger");
      await thresholdsChecked();
      for (const [key, objectId] of [
        ["companion-moves", "fixture.companion"],
        ["keeper-moves", "fixture.keeper"],
      ] as const) {
        const revision = BigInt(
          await owner.sql(
            "SELECT revision::text FROM clockgrove.partition_states",
          ),
        );
        expect(
          (
            await owner.submit({
              ...advanceCommand(owner.world, key, 0n, revision),
              type: "movement.start",
              payload: {
                schemaVersion: 1,
                objectId,
                destination: {
                  kind: "pose",
                  pose: {
                    frameId: "frame-grove",
                    frameVersion: 1,
                    coordinates: [9000n, 9000n],
                  },
                },
                unitsPerSecond: 1000n,
              },
            })
          ).status,
        ).toBe(200);
      }
      await expect
        .poll(() =>
          owner.sql(
            `SELECT string_agg(evidence || '/' || status, ' ')
             FROM clockgrove.actor_activations WHERE configuration_id = 'own-move'`,
          ),
        )
        .toBe(
          `journal:${await owner.sql(
            "SELECT event_id FROM clockgrove.events WHERE command_id = 'keeper-moves' AND event_type = 'movement.started'",
          )}/noop`,
        );
      expect(
        await owner.sql(
          "SELECT count(*)::text FROM clockgrove.actor_activations WHERE configuration_id = 'own-move-hunger'",
        ),
      ).toBe("0");

      // A threshold naming a need wakes only for its own actor's crossing of that need. The world's
      // needs start near their thresholds, so one simulated day brings four crossings in one space:
      // the companion's hunger, then the companion's, the dependent's and the keeper's thirst. The
      // dependent's hunger threshold sees its own thirst crossing and the companion's hunger
      // crossing, and is woken by neither; its thirst threshold is woken by its own crossing, not by
      // the companion's before it.
      const dependentRead = (await pages("fixture.dependent")).length;
      expect(
        (
          await owner.submit(
            advanceCommand(
              owner.world,
              "crossings",
              8_640_000_000n + BigInt(DAY),
              null,
            ),
          )
        ).status,
      ).toBe(200);
      expect(
        await owner.sql(
          `SELECT string_agg(event_id || '=' || m[2] || ':' || m[1], ' ' ORDER BY journal_position)
           FROM clockgrove.events, regexp_match(payload::text,
             '\\["need", \\["string", "(\\w+)"\\]\\], \\["objectId", \\["string", "([^"]+)"') AS m
           WHERE event_type = 'needs.threshold-crossed'`,
        ),
      ).toBe(
        "crossings:event:15=fixture.companion:hunger crossings:event:33=fixture.companion:thirst crossings:event:34=fixture.dependent:thirst crossings:event:35=fixture.keeper:thirst",
      );
      // The dependent's cursor starts at its configuration, before the day's events, so it reads
      // its own thirst crossing only on a later page than its first.
      expect(
        Number(
          await owner.sql(`SELECT count(*) FROM clockgrove.events
            WHERE command_id = 'crossings' AND journal_position < (SELECT journal_position
              FROM clockgrove.events WHERE event_id = 'crossings:event:34')`),
        ),
      ).toBeGreaterThanOrEqual(PAGE);
      await expect
        .poll(() =>
          owner.sql(
            `SELECT string_agg(configuration_id || '=' || evidence || '/' || status, ' ' ORDER BY configuration_id)
             FROM clockgrove.actor_activations WHERE configuration_id IN ('companion-hunger', 'dependent-thirst')`,
          ),
        )
        .toBe(
          "companion-hunger=journal:crossings:event:15/noop dependent-thirst=journal:crossings:event:34/noop",
        );
      expect(
        await owner.sql(
          "SELECT count(*)::text FROM clockgrove.actor_activations WHERE configuration_id = 'dependent-hunger'",
        ),
      ).toBe("0");
      // The owner read the dependent's journal in pages of `PAGE` (issue 630 review): a full page
      // with more after it, and none larger. At 64 the day's first 36 events would be one page.
      const dependentPages = (await pages("fixture.dependent")).slice(
        dependentRead,
      );
      expect(dependentPages).toContain(`${PAGE}+`);
      expect(
        Math.max(...dependentPages.map((page) => Number.parseInt(page, 10))),
      ).toBe(PAGE);

      // The same scheduled-intention wake sent twice: one activation, one message and one effect.
      // Its turn proposes the pack's `resource.offer`: one command receipt per turn.
      const offer = "fixture:offer fixture.water-bowl water";
      await configure("twice", "scheduled_intention", { input: offer });
      // A command is decided under the owner's trusted talk context, which a direct message sets.
      const hello = {
        version: 1,
        ...owner.scope,
        sessionId,
        messageId: "twice-hello",
        text: "Hi",
      };
      expect(
        (await owner.request("/v1/runtime/talk", hello, MEMBER)).status,
      ).toBe(200);
      const effects = async () =>
        Number(
          await owner.sql("SELECT count(*) FROM clockgrove.command_receipts"),
        );
      const before = (await counts()).split("/");
      const e0 = await effects();
      const twice = { kind: "scheduled_intention", scheduleId: "twice" };
      const first = await wake("twice", "twice-root", twice);
      const second = await wake("twice", "twice-root", twice);
      expect(second.activationId).toBe(first.activationId);
      const after = (await counts()).split("/");
      // One turn: its inbound message and its reply.
      expect(after.map((n, i) => Number(n) - Number(before[i]))).toEqual([
        1, 1, 2,
      ]);
      expect((await effects()) - e0).toBe(1);
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root = 'twice-root'`,
        ),
      ).toBe("1");

      // The model budget renews with its period on the test's clock, with no real wait: a daily
      // period ends at the next UTC midnight, and the reservations made in it end with it.
      const spent = await post("configure", {
        configuration: configuration("renewal", "heartbeat", {
          enabled: false,
        }),
        policy: { ...policy, budgetPeriodMs: DAY },
      });
      const endsAt = (Math.floor(owner.clock.now() / DAY) + 1) * DAY;
      expect(spent.modelCallsReserved).toBeGreaterThan(0);
      expect(spent.period).toMatchObject({ periodMs: DAY, endsAt });
      await owner.clock.set(endsAt);
      expect(await post("inspect")).toMatchObject({
        modelCallsReserved: 0,
        period: { periodMs: DAY, wakes: 0, endsAt: endsAt + DAY },
      });
    });
  },
  90_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "answers 403 to a policy-only configure from a member without the operator grant",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const configure = (fields: object) =>
        owner.request(
          "/v1/runtime/activations/configure",
          { version: 1, scope: owner.scope, actorId: ACTOR, ...fields },
          MEMBER,
        );
      const grants = (change: string) =>
        owner.sql(
          `UPDATE clockgrove.world_memberships SET grants=${change} WHERE principal_id='principal-runtime'`,
        );
      const revoked = () =>
        owner.sql(
          `SELECT array_to_string(revoked_capabilities, ',') FROM clockgrove.actor_activation_policies WHERE actor_id='${ACTOR}'`,
        );
      await grants("array_remove(grants,'runtime:world-operate')");
      const sessionId = decodeConversationSession(
        (
          await owner.request(
            "/v1/runtime/conversations/create",
            { version: 1, ...owner.scope, actorId: ACTOR },
            MEMBER,
          )
        ).body,
      ).sessionId;
      const withConfiguration = await configure({
        configuration: {
          id: "watch",
          sessionId,
          kind: "heartbeat",
          nextWakeAt: null,
          intervalMs: null,
          input: "Watch",
          priority: 1,
          enabled: false,
          compiledRoutine: "escalate",
        },
        policy: {
          allowModel: true,
          modelBudget: 10,
          revokedCapabilities: ["perception.list"],
        },
      });
      expect(withConfiguration.status).toBe(200);
      const policyOnly = {
        policy: { allowModel: false, modelBudget: 0, revokedCapabilities: [] },
      };
      expect(await configure(policyOnly)).toMatchObject({
        status: 403,
        body: { error: "authorization_refused" },
      });
      expect(await revoked()).toBe("perception.list");
      await grants("grants||ARRAY['runtime:world-operate']");
      expect((await configure(policyOnly)).status).toBe(200);
      expect(await revoked()).toBe("");
    });
  },
  60_000,
);
