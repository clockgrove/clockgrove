import assert from "node:assert/strict";
import { Client } from "pg";
import { worldScope } from "./world-pack.js";

/** Resolve the original marker before letting the Worker resume the durable preview. */
export async function previousMarker(
  connectionString: string,
  directory: string,
  candidate: string,
  deployedAt: number,
) {
  const scope = await worldScope(directory);
  // Use the same read-only window as hostedPreview.
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 30_000,
    query_timeout: 30_000,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const prefix = `wave8-${candidate}-`;
    const { rows } = await client.query<{ run_id: string }>(
      `SELECT run_id FROM clockgrove.authoring_workflows
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
         AND request_encoding='canonical-node' AND run_id LIKE $4
       ORDER BY run_id DESC LIMIT 1`,
      [scope.tenantId, scope.worldId, scope.timelineId, `${prefix}%`],
    );
    const marker = rows[0]?.run_id;
    assert(marker, "No Wave 8 start for this candidate");
    // Epoch milliseconds have fixed width, including for reruns of one deploy job.
    const timestamp = marker.slice(prefix.length);
    assert.match(timestamp, /^\d{13}$/u);
    assert(Number(timestamp) < deployedAt, "Expected a staging redeploy after start");
    return marker;
  } finally {
    await client.end();
  }
}
