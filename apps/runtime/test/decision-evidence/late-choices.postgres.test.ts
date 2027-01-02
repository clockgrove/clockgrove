// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Where time moves with play a step commits while a character's model is still answering, the next step records the late answer as its input even after a restart and a failed try, a crash after that step never uses the answer twice, the step replays exactly with no model, and nobody outside can take a step.
import {
  type HeldChoice,
  LateChoices,
  replayUtilityCommand,
  worldStateHash,
} from "@clockgrove/application";
import {
  decodeBrowserScope,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { executeWorldKernel, type WorldKernelInput } from "@clockgrove/kernel";
import { ScriptedDecider } from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
import { RUBRIC_PILOT_MODEL } from "../../src/actor-model.js";
import { utilityDriver } from "../../src/decision-shadow.js";
import { decodeWorldCommandInput, PostgreSqlCommandOwner } from "../../src/world-commands.js";
import { advanceCommand } from "../world-fixture.js";
import { fixtureForkAuthor } from "../world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../world-owner/native-harness.js";
import { declaredFromPack } from "./declared-choices.js";

const FILE = "apps/runtime/test/decision-evidence/late-choices.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "owns the native runtime and PostgreSQL",
  () => runNativeWorldOwnerProcess(FILE),
  210_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "takes a model's late choice at the character's next step",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const { world, scope, sql } = owner;
      const context = constructTrustedExecutionContext({
        ...fixtureForkAuthor(owner, "late-choices"),
        grants: ["runtime:world-command"],
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      });
      const { model } = RUBRIC_PILOT_MODEL.aliases[0]!.routes[0]!;
      const answer = {
        kind: "answer",
        answer: { type: "choice", label: "stay:", confidence: 1 },
        costUsd: 0,
      } as const;
      // The model holds every answer until it is let go.
      const thinking = Promise.withResolvers<void>();
      class SlowDecider extends ScriptedDecider {
        override async decide(call: Parameters<ScriptedDecider["decide"]>[0]) {
          await thinking.promise;
          return super.decide(call);
        }
      }
      const scripted = new SlowDecider({
        [`vercel-ai-gateway/${model}`]: Array(8).fill(answer),
      });
      const asking: Promise<void>[] = [];
      const kept = new Map<string, HeldChoice | null>();
      let dying = false;
      const choices = () =>
        new LateChoices((work) => void asking.push(work), {
          get: async (actorId) => kept.get(actorId),
          put: async (actorId, held) => {
            // The step has committed, and its owner is gone before it lets go of the answer.
            if (dying && held === null) throw new Error("the owner is gone");
            kept.set(actorId, held);
          },
        });
      const policy = declaredFromPack(world.behavior.policy);
      const utility = {
        ...world.behavior.policy.utility!,
        ambiguity: policy.ambiguity,
        decisionPoints: {
          ...policy.decisionPoints,
          points: policy.decisionPoints.points.map((point) => ({
            ...point,
            modelAlias: RUBRIC_PILOT_MODEL.alias,
          })),
        },
      };
      const pack = { ...world.behavior, policy: { ...world.behavior.policy, utility } };
      let initial: WorldKernelInput | undefined;
      let failing: "taken" | "kept" | undefined;
      class DeclaredOwner extends PostgreSqlCommandOwner {
        override behaviorPorts(...args: Parameters<PostgreSqlCommandOwner["behaviorPorts"]>) {
          const ports = super.behaviorPorts(...args);
          return {
            ...ports,
            behavior: { ...ports.behavior, behaviorFor: async () => pack },
            kernel: (input: WorldKernelInput) => {
              initial ??= input;
              // The step has taken its answers, or also kept them with its receipt, and isn't recorded.
              const answers = input.utilityAnswers;
              if (answers && failing === (typeof answers[0] === "string" ? "taken" : "kept"))
                throw new Error("the owner is gone");
              return executeWorldKernel(input);
            },
          };
        }
      }
      await owner.withSqlClient(async (client) => {
        const place = decodeBrowserScope(scope);
        const births = "clockgrove_birth.world_birth_states";
        const clock = decodeCanonicalNode(
          JSON.parse(await sql(`SELECT clock_policy FROM ${births}`)),
        );
        const played = JSON.stringify(encodeCanonicalNode({ ...(clock as object), time: "play" }));
        await sql(
          `SET session_replication_role = replica; UPDATE ${births} SET clock_policy = '${played}'`,
        );
        /** The world's owner, as it starts: what it holds in memory is gone, and what it kept is not. */
        const started = () =>
          new DeclaredOwner(
            client,
            undefined,
            undefined,
            undefined,
            undefined,
            utilityDriver(
              { WORLD_MODEL_CONFIG: JSON.stringify(RUBRIC_PILOT_MODEL) },
              (operation) => owner.withSqlClient(operation),
              scripted,
              choices(),
            ),
          );
        const outside = decodeWorldCommandInput({
          schemaVersion: 1,
          ...scope,
          routingEpoch: "1",
          authorityEpoch: "1",
          command: encodeCanonicalNode(advanceCommand(world, "outside", 160_000n, null)),
        });
        expect(await started().submit(outside, context)).toMatchObject({
          value: { refusal: { check: "clock.moves-with-play" } },
        });
        /** One step, and what it recorded of the choices it took, proved by a replay with no model. */
        const step = async (time: bigint) => {
          initial = undefined;
          const commands = started();
          const clockOwner = (await commands.reader.clockOwner(place))!;
          const taken = await commands["dueWorkStep"](clockOwner, place, undefined, time, true);
          const [{ commandId, outcome, value }] = taken.commands as [(typeof taken.commands)[0]];
          expect(outcome).toBe("committed");
          const receipt = await sql(
            `SELECT result#>'{projectionDelta,utilityDecisions}' FROM clockgrove.command_receipts WHERE command_id='${commandId}'`,
          );
          // Nobody had a close call to settle.
          if (!receipt) return [];
          const recorded: unknown = JSON.parse(receipt);
          const calls = scripted.calls.length;
          const replay = replayUtilityCommand(initial!, recorded).result;
          expect(value).toMatchObject({ stateHash: worldStateHash(replay.state) });
          expect(scripted.calls).toHaveLength(calls);
          return (decodeCanonicalNode(recorded) as { record: Record<string, unknown> }[]).map(
            ({ record }) => record,
          );
        };
        const first = await step(160_000n);
        expect(first.length).toBeGreaterThan(0);
        for (const { choice, fallback, modelChoice } of first)
          expect([choice, modelChoice]).toEqual([fallback, null]);
        // The step is on the record and no model has answered yet.
        expect(scripted.calls).toHaveLength(0);
        thinking.resolve();
        await Promise.all(asking);
        expect(scripted.calls.length).toBeGreaterThan(0);

        const [late] = await step(320_000n);
        expect(late).toMatchObject({ status: "picked", modelChoice: "stay:", choice: "stay:" });
        await Promise.all(asking);

        // A step that took an answer fails. Nobody asks for a newer one, and the next owner's try
        // records the same.
        const calls = scripted.calls.length;
        for (failing of ["taken", "kept"] as const) {
          await expect(step(480_000n)).rejects.toThrow("the owner is gone");
          await Promise.all(asking);
          expect(scripted.calls).toHaveLength(calls);
        }
        failing = undefined;
        const [again] = await step(480_000n);
        expect(again).toMatchObject({ status: "picked", modelChoice: "stay:" });
        const actorId = again!.actorId as string;
        expect(kept.get(actorId)).toBeNull();
        let time = 480_000n;
        /** The character's next decision, however many steps away. */
        const next = async () => {
          for (;;) {
            time += 160_000n;
            const decided = (await step(time)).find((record) => record.actorId === actorId);
            if (decided) return decided;
          }
        };
        // That try's answers were on its receipt, so it is the next decision that asks.
        expect(await next()).toMatchObject({ modelChoice: null });
        await Promise.all(asking);

        // The owner dies once a step that used an answer has committed. The next owner finds that on
        // the record and asks again, and the decision after takes the new answer.
        dying = true;
        await expect(next()).rejects.toThrow("the owner is gone");
        expect(kept.get(actorId)).toBeTruthy();
        dying = false;
        expect(await next()).toMatchObject({ modelChoice: null });
        await Promise.all(asking);
        expect(await next()).toMatchObject({ status: "picked", modelChoice: "stay:" });
      });
    });
  },
  210_000,
);
