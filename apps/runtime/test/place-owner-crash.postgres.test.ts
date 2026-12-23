import { decodeCanonicalNode, type WorldCommandResult } from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  advanceCommand,
  commandCounts,
  kernelModel,
  pureStep,
  stateHash,
} from "./world-fixture.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  type NativeResponse,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/place-owner-crash.postgres.test.ts";
/** Holds the runtime's next place write (a revision change) open for `seconds`, once. */
const hold = (name: string, seconds: number) =>
  `CREATE SEQUENCE public.${name}; GRANT USAGE ON SEQUENCE public.${name} TO clockgrove_runtime;
   CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
     IF NEW.revision <> OLD.revision THEN
       IF nextval('public.${name}') = 1 THEN PERFORM pg_sleep(${seconds}); END IF;
     END IF;
     RETURN NEW;
   END $$;
   CREATE TRIGGER ${name} BEFORE UPDATE ON clockgrove.partition_states FOR EACH ROW EXECUTE FUNCTION public.${name}()`;
const SLEEPING =
  "SELECT count(*) FROM pg_stat_activity WHERE usename='clockgrove_runtime' AND wait_event='PgSleep'";

describe("a place's owner killed around its batch write (issue 1968)", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns the native process and disposable PostgreSQL",
    async () => {
      await runNativeWorldOwnerProcess(FILE);
    },
    240_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "killed before the write, during it and after the commit before the answers leave, it loses no answered act, runs none twice, and answers a retry with the first answer",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { world, sql } = owner;
        const model = kernelModel(world);
        const query = new URLSearchParams(owner.scope);
        const value = (response: NativeResponse) =>
          (decodeCanonicalNode(canonicalResponse(response.body)) as WorldCommandResult).value;
        /** What the act commits, from the pure kernel on the model of every act before it. */
        const expected = async (command: CommandEnvelope<string, unknown>) => {
          const pure = pureStep(world, model, command);
          return {
            counts: `1|1|${pure.events.length}`,
            value: {
              status: "committed",
              revision: model.state.revision.toString(),
              simulationTime: model.state.simulationTime.toString(),
              complete: pure.complete,
              eventCount: pure.events.length,
              stateHash: await stateHash(model.state),
            },
          };
        };
        let time: bigint = world.birth.state.simulationTime;
        const act = (key: string) => {
          time += 60_000n;
          return advanceCommand(world, key, time, null);
        };

        const answered = act("place-answered");
        const kept = await expected(answered);
        const first = await owner.submit(answered);
        expect({ status: first.status, value: value(first) }).toEqual({
          status: 200,
          value: kept.value,
        });

        for (const stage of ["before-write", "during", "after-commit"] as const) {
          const killed = act(`place-killed-${stage}`);
          const want = await expected(killed);
          let response: NativeResponse;
          if (stage === "during") {
            // The batch's one statement sleeps in PostgreSQL while its owner dies.
            await sql(hold("place_write_held", 3));
            const pending = owner.submit(killed);
            await waitForOwnerSql(sql, SLEEPING, "1");
            await owner
              .request(`/scene/place-kill?${query}&stage=now`, null)
              .catch(() => undefined);
            response = await pending;
          } else {
            await owner.request(`/scene/place-kill?${query}&stage=${stage}`, null);
            response = await owner.submit(killed);
          }
          // The killed owner answered nothing.
          expect(response.status).not.toBe(200);
          // A retry, on the owner's next incarnation, gets the act's one answer, and so does the next.
          for (let retry = 0; retry < 2; retry++) {
            const retried = await owner.submit(killed);
            expect({ status: retried.status, value: value(retried) }).toEqual({
              status: 200,
              value: want.value,
            });
          }
          expect(await commandCounts(sql, killed.commandId)).toBe(want.counts);
          expect(await commandCounts(sql, answered.commandId)).toBe(kept.counts);
        }
        expect(await sql("SELECT state_hash FROM clockgrove.partition_states")).toBe(
          await stateHash(model.state),
        );
      });
    },
    180_000,
  );
});
