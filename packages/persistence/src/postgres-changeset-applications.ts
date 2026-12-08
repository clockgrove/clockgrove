import type {
  changesetApplicationDeclaration,
  RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { AuthorityDecisionId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

type Declaration = ReturnType<typeof changesetApplicationDeclaration>;
interface BranchAuthorScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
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
            manifestHash: string;
            branchTimelineId: string;
            parentTimelineId: string;
            baseHeads: Declaration["heads"];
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
