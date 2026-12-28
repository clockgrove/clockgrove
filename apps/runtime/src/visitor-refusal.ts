import type { WorldCommandPorts } from "@clockgrove/application";
import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  guestScenePosition,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { worldAuthorization } from "./world-commands.js";

/** Keep the trial local to a single command, outside the receipt and the preview rollback. */
export function refusalHistory(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
) {
  let trial: Parameters<NonNullable<WorldCommandPorts["visitorHistory"]>> | undefined;
  const capture: NonNullable<WorldCommandPorts["visitorHistory"]> = (...args) => {
    trial = args;
  };
  async function explanation() {
    const { personaId, worldMembershipId, principalId } = context;
    if (!trial || !personaId || !worldMembershipId || context.callerKind !== "person") return;
    const [through, possible] = trial;
    const authorization = worldAuthorization(context);
    const stored = await reader.hydrate(authorization, scope);
    const { looked, consumed } = await guestScenePosition(client, authorization, {
      ...scope,
      partitionId: stored.partitionId,
      personaId,
      worldMembershipId,
    });
    const after = looked !== null && (consumed === null || looked > consumed) ? looked : consumed;
    if (after === null || after >= through || through > stored.coveredHeadSequence) return;
    let cause: bigint | undefined;
    let words: string | undefined;
    await readScenePerceptions(
      client,
      reader,
      context,
      {
        principalId,
        acknowledgedRevision: null,
        connectionVersion: 1,
        audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
      },
      {
        stored,
        after,
        describe: false,
        cues: [],
        guestEvidence: {
          page: { through, complete: () => false },
          joined() {},
          transition(before, state, event) {
            if (before === state) return;
            const remainsPossible = possible(state);
            if (remainsPossible || possible(before)) {
              words = undefined;
              cause =
                event.attribution.personaId === personaId || remainsPossible
                  ? undefined
                  : event.partitionSequence;
            }
          },
          perceived(frame, sequence) {
            if (cause === sequence && "description" in frame) words = frame.description;
          },
        },
      },
    );
    return words;
  }
  return {
    capture,
    async explain(reason: string) {
      // A missing history or observer grant must never change a refusal into an error.
      const words = await explanation().catch(() => undefined);
      return words ? reason + " " + words : reason;
    },
  };
}
