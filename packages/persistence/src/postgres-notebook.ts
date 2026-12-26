import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { authorizeReader, lineage, withVisitorEvidence } from "./postgres-visitors.js";

type VisitorScope = Parameters<typeof authorizeReader>[2];

/** What the answer to one of a visitor's own acts told them, and where the act stands in the journal. */
export interface OwnAnswer {
  readonly eventId: string;
  readonly sequence: bigint;
  readonly simulationTime: bigint;
  /** The answer as its receipt keeps it. */
  readonly value: Readonly<Record<string, unknown>>;
  /** What a ruling on the visitor's own words said, when they came to something. */
  readonly ruling: string | null;
}

/** The first event that gave the caller a place in this partition; undefined when they never had one. */
export function visitorSince(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
): Promise<bigint | undefined> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `SELECT min(partition_sequence)::text AS sequence ${lineage} AND event_type='VisitorTransition'
         AND principal_id=clockgrove.runtime_principal_id()
         AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9`,
      values,
    );
    const { sequence } = rows[0] as { sequence: string | null };
    return sequence === null ? undefined : BigInt(sequence);
  });
}

/**
 * What the caller's own acts told them, for acts whose first event is after `after` and no later than
 * `through`. It starts from the journal's events, so an act that is out of play tells nothing.
 */
export function visitorAnswers(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  after: bigint,
  through: bigint,
): Promise<readonly OwnAnswer[]> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    // An act may have left only private evidence; that evidence is counted here and never returned.
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `WITH acts AS (
           SELECT DISTINCT ON (command_id) command_id, timeline_id, event_id, partition_sequence, simulation_time
             ${lineage} AND partition_sequence>$10 AND partition_sequence<=$11
            ORDER BY command_id, partition_sequence)
         SELECT a.event_id AS "eventId", a.partition_sequence::text AS sequence,
                a.simulation_time::text AS "simulationTime", r.result->'value' AS value, ruled.reason AS ruling
           FROM acts a
           JOIN clockgrove.command_receipts r ON r.tenant_id=$1 AND r.command_id=a.command_id
           LEFT JOIN LATERAL (
             SELECT e.payload#>>'{outcome,reason}' AS reason FROM clockgrove.events e
              WHERE e.tenant_id=$1 AND e.command_id=a.command_id AND e.timeline_id=a.timeline_id
                AND e.event_type='visitor.referee' AND NOT coalesce(e.payload->'outcome' ? 'code', true)
              LIMIT 1) ruled ON true
          WHERE r.status='committed' AND r.attribution->>'principalId'=clockgrove.runtime_principal_id()
            AND r.attribution->>'worldMembershipId'=$8 AND r.attribution->>'personaId'=$9
            AND (r.result->'value' ?| ARRAY['answer','examined','found','learned','sounds'] OR ruled.reason IS NOT NULL)
            AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE e.tenant_id=$1 AND e.command_id=a.command_id
              AND e.timeline_id=a.timeline_id AND e.partition_id=$4 AND e.partition_sequence<=$10)
          ORDER BY a.partition_sequence`,
        [...values, after.toString(), through.toString()],
      ),
    );
    return (
      rows as (Omit<OwnAnswer, "sequence" | "simulationTime"> & Record<string, string>)[]
    ).map(({ eventId, sequence, simulationTime, value, ruling }) => ({
      eventId,
      sequence: BigInt(sequence!),
      simulationTime: BigInt(simulationTime!),
      value,
      ruling,
    }));
  });
}
