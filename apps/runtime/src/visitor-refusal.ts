import {
  type ArtifactStore,
  type StoredEvent,
  VISITOR_MOBILITY,
  type WorldCommandPorts,
} from "@clockgrove/application";
import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  visitorSince,
} from "@clockgrove/persistence";
import { askedResident } from "./scene-friends.js";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { worldAuthorization } from "./world-commands.js";

/** Keep the trial local to a single command, outside the receipt and the preview rollback. */
export function refusalHistory(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  artifacts?: (client: PostgreSqlClient) => ArtifactStore,
) {
  let trial: Parameters<NonNullable<WorldCommandPorts["visitorHistory"]>> | undefined;
  const capture: NonNullable<WorldCommandPorts["visitorHistory"]> = (...args) => {
    trial = args;
  };
  async function explanation() {
    const { personaId, worldMembershipId, principalId } = context;
    if (!trial || !personaId || !worldMembershipId || context.callerKind !== "person") return;
    const [partitionId, through, possible] = trial;
    const authorization = worldAuthorization(context);
    const stored = await reader.hydrate(authorization, scope);
    if (stored.partitionId !== partitionId || through > stored.coveredHeadSequence) return;
    const since = await visitorSince(client, authorization, {
      ...scope,
      partitionId: stored.partitionId,
      personaId,
      worldMembershipId,
    });
    if (since === undefined || since >= through) return;
    // A look advances delivery, but doesn't undo what made this act impossible.
    const after = since - 1n;
    let last: { state: Parameters<typeof possible>[0]; allowed: boolean } | undefined;
    const own = (event: StoredEvent) =>
      event.attribution.personaId === personaId && !askedResident(event);
    let cause: StoredEvent | undefined;
    let current: StoredEvent | undefined;
    let moved: string | undefined;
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
        ...(artifacts && { artifacts: artifacts(client) }),
        after,
        describe: false,
        cues: [],
        guestEvidence: {
          page: { through, complete: () => false },
          joined() {},
          transition(before, state, event) {
            current = event;
            if (before === state) return;
            const remainsPossible = possible(state);
            const wasPossible = last?.state === before ? last.allowed : possible(before);
            last = { state, allowed: remainsPossible };
            if (remainsPossible || wasPossible) {
              words = undefined;
              moved = undefined;
              cause = own(event) || remainsPossible ? undefined : event;
            }
          },
          perceived(frame, sequence, _source, category) {
            if (
              !cause ||
              !current ||
              sequence !== current.partitionSequence ||
              !("description" in frame)
            )
              return;
            // An agreement and the resulting lift are two events of the same act.
            const completesLift = category === "together" && cause.commandId === current.commandId;
            const object =
              category === "handling" && current.type === VISITOR_MOBILITY && "targetId" in frame
                ? frame.targetId
                : undefined;
            // When the thing was moved again, its latest witnessed placement explains where it went.
            if (
              cause === current ||
              completesLift ||
              (moved && moved === object && !own(current))
            ) {
              words = frame.description;
              moved = object;
            }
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
