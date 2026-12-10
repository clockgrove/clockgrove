import type {
  changesetApplicationDeclaration,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
} from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  changesetAdmissionCommandId,
  mintAuthorityDecisionId,
} from "@clockgrove/application";
import type { AuthorityDecisionId } from "@clockgrove/contracts";
import {
  type AuthorityDecisionInputs,
  constructActorAddress,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

type AdmissionStatus =
  | "registered"
  | "existing"
  | "idempotency_conflict"
  | "base_mismatch"
  | "authority_refused";
type Declaration = ReturnType<typeof changesetApplicationDeclaration>;
interface BranchAuthorScope extends RuntimeAuthorizationScope {
  readonly membershipId: string;
}

function parameters(scope: BranchAuthorScope, changesetId: string) {
  return [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.spaceId,
    scope.membershipId,
    changesetId,
  ];
}

export class PostgreSqlChangesetApplications {
  constructor(private readonly client: PostgreSqlClient) {}

  /** Admit under current world authority and record any refusal before returning it to the caller. */
  async admit(
    caller: TrustedExecutionContext,
    scope: BranchAuthorScope,
    declaration?: Declaration,
  ) {
    if (
      caller.tenantId !== scope.tenantId ||
      caller.worldId !== scope.worldId ||
      caller.spaceId !== scope.spaceId ||
      caller.timelineId === scope.timelineId ||
      (declaration !== undefined &&
        (caller.timelineId !== declaration.parentTimelineId ||
          declaration.branchTimelineId !== scope.timelineId))
    ) {
      throw new AuthorizationRefusedError("changeset admission scope mismatch");
    }
    return withClientTransaction(this.client, { authorization: caller }, async () => {
      const member = await this.client.query(
        "SELECT clockgrove.lock_changeset_author($1,$2,$3,$4,$5) AS allowed",
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, scope.membershipId],
      );
      const allowed =
        declaration !== undefined &&
        (member.rows[0] as { allowed: boolean }).allowed &&
        caller.worldMembershipId === scope.membershipId &&
        caller.grants.some((g) => g === "runtime:world-author") &&
        caller.privacyCeiling.allowedCategories.includes("public_scene");
      const commandId = changesetAdmissionCommandId(
        caller.principalId,
        caller.requestId,
        scope.timelineId,
        allowed,
      );
      // Denials retain the request and scope; they occur even when the caller may not read a fork to compile its changeset.
      const bytes = allowed ? declaration.canonical : new TextEncoder().encode(commandId);
      const decisionId = mintAuthorityDecisionId(commandId);
      const attribution = {
        principalId: caller.principalId,
        effectiveActorId: caller.principalId,
        worldMembershipId: caller.worldMembershipId,
        causalRootActionId: decodeOpaqueId("action:" + commandId, "ActionId"),
      };
      const target = constructActorAddress({
        tenantId: caller.tenantId,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
        kind: "world",
        id: scope.worldId,
      });
      const claimed = await this.client.query(
        `INSERT INTO clockgrove.command_receipts(tenant_id,command_id,request_hash,command_bytes,target_address,status,
            provenance,attribution,action_id,correlation_id,expected)
          VALUES($1,$2,'sha256:'||encode(sha256($3::bytea),'hex'),$3,$4,'pending','attributed',$5,$6,$7,'{}')
          ON CONFLICT ON CONSTRAINT command_receipts_pkey DO NOTHING RETURNING command_id`,
        [
          scope.tenantId,
          commandId,
          bytes,
          JSON.stringify(target),
          JSON.stringify(attribution),
          attribution.causalRootActionId,
          caller.correlationId,
        ],
      );
      if (claimed.rows.length === 0) {
        const prior = await this.client.query(
          "SELECT command_bytes=$3 AS same, result->>'status' AS status FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2",
          [scope.tenantId, commandId, bytes],
        );
        const row = prior.rows[0] as { same: boolean; status: AdmissionStatus } | undefined;
        if (!row) throw new Error("missing changeset admission receipt");
        return row.same ? row.status : "idempotency_conflict";
      }
      const inputs: AuthorityDecisionInputs = {
        principalId: caller.principalId,
        ...(caller.worldMembershipId ? { worldMembershipId: caller.worldMembershipId } : {}),
        ...(caller.personaId ? { personaId: caller.personaId } : {}),
        roles: caller.roles,
        grants: caller.grants,
        privacyCeiling: caller.privacyCeiling,
        callerKind: caller.callerKind,
        authentication: caller.authentication,
        ...(allowed ? { changeset: declaration.evidence } : {}),
      };
      await this.client.query(
        `INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,
          action_id,attribution,inputs,reason_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          scope.tenantId,
          decisionId,
          commandId,
          allowed ? "allow" : "deny",
          scope.worldId,
          scope.timelineId,
          attribution.causalRootActionId,
          JSON.stringify(attribution),
          JSON.stringify(inputs),
          allowed ? null : "world_author_required",
        ],
      );
      const status: AdmissionStatus = allowed
        ? await this.register(scope, declaration, decisionId)
        : "authority_refused";
      const committed = status === "registered" || status === "existing";
      await this.client.query(
        `UPDATE clockgrove.command_receipts SET status=$3,authority_decision_id=$4,result=$5,committed_at=statement_timestamp()
          WHERE tenant_id=$1 AND command_id=$2`,
        [
          scope.tenantId,
          commandId,
          committed ? "committed" : "rejected",
          decisionId,
          JSON.stringify({ status }),
        ],
      );
      return status;
    });
  }

  /** Invoke inside the same transaction as the author's allowing decision. */
  async register(
    scope: BranchAuthorScope,
    declaration: Declaration,
    decisionId: AuthorityDecisionId,
  ) {
    if (scope.timelineId !== declaration.branchTimelineId)
      throw new Error("changeset branch mismatch");
    const { evidence } = declaration;
    const result = await this.client.query(
      "SELECT clockgrove.register_changeset_application($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::bytea,$12,$13::jsonb) AS status",
      [
        ...parameters(scope, evidence.id),
        decisionId,
        declaration.parentTimelineId,
        evidence.manifestHash,
        JSON.stringify(declaration.heads),
        declaration.canonical,
        evidence.hash,
        JSON.stringify(evidence.commands),
      ],
    );
    return (
      result.rows[0] as {
        status: "registered" | "existing" | "idempotency_conflict" | "base_mismatch";
      }
    ).status;
  }

  /** Call within the journal transaction that executes the authorized physical command. */
  async authorizeStep(
    scope: BranchAuthorScope,
    changesetId: string,
    command: Pick<
      Declaration["evidence"]["commands"][number],
      "commandId" | "type" | "version" | "payloadHash"
    >,
  ) {
    const result = await this.client.query(
      "SELECT clockgrove.authorize_changeset_step($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS allowed",
      [
        ...parameters(scope, changesetId),
        command.commandId,
        command.type,
        command.version,
        command.payloadHash,
      ],
    );
    return (result.rows[0] as { allowed: boolean }).allowed;
  }

  async read(
    authorization: RuntimeAuthorizationContext,
    scope: BranchAuthorScope,
    changesetId: string,
  ) {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.read_changeset_application($1,$2,$3,$4,$5,$6) AS application",
        parameters(scope, changesetId),
      );
      return (
        result.rows[0] as {
          application: {
            changesetId: string;
            changesetHash: string;
            canonical: string;
            commandPermission: boolean;
            manifestHash: string;
            branchTimelineId: string;
            parentTimelineId: string;
            baseHeads: Declaration["heads"];
            branchStatus: "applying" | "ready" | "apply_failed";
            status: "applying" | "ready" | "apply_failed";
            commands: Array<
              Declaration["evidence"]["commands"][number] & {
                receipt: {
                  status: string;
                  result: unknown;
                  canonicalEventIds: string[];
                  authorityDecisionId: string | null;
                  requestHash: string;
                } | null;
              }
            >;
          } | null;
        }
      ).application;
    });
  }
}
