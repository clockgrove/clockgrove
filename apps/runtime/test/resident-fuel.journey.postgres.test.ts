// test-tier: 1
// test-seconds: 20
// test-claim: The keeper remembers both fuel transitions of a lamp under an open lid.
// test-reason: Scheduled commands and private episodes meet at the PostgreSQL journal.

import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { lamp, lid, witness } from "./resident-witness.js";
import { comeInAmounts, putResource } from "./visitor-fixture.js";

it("remembers a lamp running low and going out without inventing a doer", (ctx) =>
  witness(
    ctx,
    async (source) => {
      await comeInAmounts(source, { hammer: ["oil", 2, { lowAt: 1, low: "Low.", out: "Out." }] });
      const path = "policies/behavior.json";
      const resource = decodeResource(source.resources[path]!, path) as {
        policy: Record<string, unknown>;
      };
      resource.policy.processes = [
        {
          id: "wick",
          firstAtMs: 160000n,
          periodMs: 60000n,
          principalId: "steward",
          command: {
            type: "amount.settle",
            payload: {
              schemaVersion: 1,
              kind: "oil",
              objectId: lamp,
              quantity: 1,
              change: "use",
              when: { burning: true },
            },
          },
        },
      ];
      await putResource(source, "policies", path, resource);
      return { fastenings: [lid] };
    },
    async ({ move, light, advance, memories }) => {
      await light();
      await move("placeInContainer", lamp);
      await advance(160000n);
      await advance(220000n);
      expect(await memories("lightAction")).toEqual([
        ["beacon.master", "lit", "light", lamp, "persona-runtime"],
        ["beacon.master", "advance160000", "run low", lamp, null],
        ["beacon.master", "advance220000", "go out", lamp, null],
      ]);
    },
  ));
