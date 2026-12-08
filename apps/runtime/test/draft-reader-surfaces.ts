import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import {
  PostgreSqlActorDocuments,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";

/** Normal reader entry points. The caller supplies a real authenticated principal and seeded manifest IDs. */
export async function draftReaderSurfaces(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  fixture: {
    actorId: string;
    sessionId: string;
    documentId: string;
    path: string;
    version: number;
    runIds: readonly string[];
  },
) {
  const { actorId, sessionId, documentId, path, version, runIds } = fixture;
  const documents = new PostgreSqlActorDocuments(client);
  const head = await documents.read(authorization, scope, actorId, path);
  const historical = await documents.read(authorization, scope, actorId, path, version);
  return withClientTransaction(client, { authorization }, async () => {
    const candidates = await documents.candidates(scope.tenantId, sessionId);
    const text = await documents.contents(scope.tenantId, [{ documentId, version }]);
    const manifests = await client.query(
      "SELECT run_id FROM clockgrove.context_manifests WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND session_id=$4 AND run_id=ANY($5::text[]) ORDER BY run_id",
      [scope.tenantId, scope.worldId, scope.timelineId, sessionId, runIds],
    );
    return {
      head: head?.documentId === documentId,
      historical: historical?.documentId === documentId,
      candidate: candidates.some((item) => item.documentId === documentId),
      text: text.has(`${documentId}@${version}`),
      manifests: manifests.rows.map((row) => String((row as { run_id: string }).run_id)),
    };
  });
}
