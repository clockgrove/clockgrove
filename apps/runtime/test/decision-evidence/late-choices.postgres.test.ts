// test-tier: 0
// test-seconds: 10
// test-claim: Where time moves with play a step commits while a character's model is still answering, the next step records the late answer as its input, and that step replays exactly with no model.
import { LateChoices, replayUtilityCommand, worldStateHash } from "@clockgrove/application";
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
      const choices = new LateChoices((work) => void asking.push(work));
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
      class DeclaredOwner extends PostgreSqlCommandOwner {
        override behaviorPorts(...args: Parameters<PostgreSqlCommandOwner["behaviorPorts"]>) {
          const ports = super.behaviorPorts(...args);
          return {
            ...ports,
            behavior: { ...ports.behavior, behaviorFor: async () => pack },
            kernel: (input: WorldKernelInput) => {
              initial ??= input;
              return executeWorldKernel(input);
            },
          };
        }
      }
      await owner.withSqlClient(async (client) => {
        const place = decodeBrowserScope(scope);
        await new PostgreSqlCommandOwner(client).followClock(place, place, "play");
        const commands = new DeclaredOwner(
          client,
          undefined,
          undefined,
          undefined,
          undefined,
          utilityDriver(
            { WORLD_MODEL_CONFIG: JSON.stringify(RUBRIC_PILOT_MODEL) },
            (operation) => owner.withSqlClient(operation),
            scripted,
            choices,
          ),
        );
        /** One step, and what it recorded of the choices it took, proved by a replay with no model. */
        const step = async (key: string, time: bigint) => {
          initial = undefined;
          const input = decodeWorldCommandInput({
            schemaVersion: 1,
            ...scope,
            routingEpoch: "1",
            authorityEpoch: "1",
            command: encodeCanonicalNode(advanceCommand(world, key, time, null)),
          });
          const { outcome, value } = await commands.submit(input, context);
          expect(outcome).toBe("committed");
          const recorded: unknown = JSON.parse(
            await sql(
              `SELECT result#>'{projectionDelta,utilityDecisions}' FROM clockgrove.command_receipts WHERE command_id='${key}'`,
            ),
          );
          const calls = scripted.calls.length;
          const replay = replayUtilityCommand(initial!, recorded).result;
          expect(value).toMatchObject({ stateHash: worldStateHash(replay.state) });
          expect(scripted.calls).toHaveLength(calls);
          return (decodeCanonicalNode(recorded) as { record: Record<string, unknown> }[]).map(
            ({ record }) => record,
          );
        };
        const first = await step("asks", 160_000n);
        expect(first.length).toBeGreaterThan(0);
        for (const { choice, fallback, modelChoice } of first)
          expect([choice, modelChoice]).toEqual([fallback, null]);
        // The step is on the record and no model has answered yet.
        expect(scripted.calls).toHaveLength(0);
        thinking.resolve();
        await Promise.all(asking);
        expect(scripted.calls.length).toBeGreaterThan(0);

        const [late] = await step("takes", 320_000n);
        expect(late).toMatchObject({ status: "picked", modelChoice: "stay:", choice: "stay:" });
      });
    });
  },
  210_000,
);
