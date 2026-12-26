import {
  ConversationRefusedError,
  clockRunsOnItsOwn,
  type RuntimeAuthorizationContext,
  type TakenBack,
  type TimelineClockPolicy,
  type undoActionOf,
} from "@clockgrove/application";
import type { EngineKept } from "@clockgrove/domain";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

interface Answer {
  readonly refused?: string;
  readonly waiting?: readonly string[];
  readonly undoId?: string;
  readonly aggregate?: unknown;
  readonly acts?: number;
  readonly players?: readonly string[];
  readonly facts?: readonly unknown[];
  readonly engine?: EngineKept;
  readonly wallTime?: string;
}

/**
 * Asks the journal to take back what a visitor's undo names, in the command's transaction with its
 * place locked. A world it did take back answers with the partition's state as it now is, which the
 * command goes on from in place of the one it locked.
 */
export async function takeBack(
  client: PostgreSqlClient,
  action: NonNullable<ReturnType<typeof undoActionOf>>,
  before: { readonly revision: bigint; readonly clock: TimelineClockPolicy },
): Promise<{ readonly takenBack: TakenBack; readonly aggregate?: unknown }> {
  const { rows } = await client.query("SELECT clockgrove.take_back($1::jsonb, $2) AS answer", [
    JSON.stringify(action),
    clockRunsOnItsOwn(before.clock),
  ]);
  const { answer } = rows[0] as { readonly answer: Answer };
  const { refused, waiting, undoId, aggregate, acts, players, facts, engine, wallTime } = answer;
  if (refused !== undefined)
    return {
      takenBack: { refused, ...(waiting && { waiting }), ...(undoId !== undefined && { undoId }) },
    };
  if (acts === undefined || !players || !facts || !engine || wallTime === undefined || !aggregate)
    throw new TypeError("PostgreSQL returned a malformed undo");
  return {
    takenBack: { ...before, wallTime: BigInt(wallTime), acts, players, facts, engine },
    aggregate,
  };
}

/** Whether the words a guest's Talk began with were taken back, by the id of the Talk or of a part of it. */
export async function talkTakenBack(
  client: PostgreSqlClient,
  tenantId: string,
  part: string,
): Promise<boolean> {
  const { rows } = await client.query("SELECT clockgrove.talk_taken_back($1, $2) AS gone", [
    tenantId,
    part,
  ]);
  return (rows[0] as { readonly gone: boolean }).gone;
}

/** A conversation, by the timeline it is on. */
interface ConversationKey {
  readonly tenantId: string;
  readonly timelineId: string;
  readonly sessionId: string;
}

/** Whether an undo closed this conversation of the caller's, archived by its participant before or not. */
export async function conversationTakenBack(
  client: PostgreSqlClient,
  { tenantId, timelineId, sessionId }: ConversationKey,
): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT clockgrove.conversation_taken_back($1, $2, $3) AS gone",
    [tenantId, timelineId, sessionId],
  );
  return (rows[0] as { readonly gone: boolean }).gone;
}

/** Holds off any undo until the caller's transaction ends. Ask before it locks a row, as an undo does. */
export async function holdLine(
  client: PostgreSqlClient,
  key: Pick<ConversationKey, "tenantId" | "timelineId">,
): Promise<void> {
  await client.query("SELECT clockgrove.hold_line($1, $2)", [key.tenantId, key.timelineId]);
}

/**
 * Refuses what a conversation that an undo closed still asks for, and holds off any undo until the caller's
 * transaction ends. Ask in the transaction that writes, before it locks a row: an undo takes this lock first.
 */
export async function holdConversationInPlay(
  client: PostgreSqlClient,
  key: ConversationKey,
): Promise<void> {
  await holdLine(client, key);
  if (await conversationTakenBack(client, key))
    throw new ConversationRefusedError("conversation_not_active");
}

/**
 * What ids derived from a timeline's history name it by. A firing or a job that happens again after an
 * undo is another one: the first keeps its receipts.
 */
export async function readLine(
  client: PostgreSqlClient,
  scope: { readonly tenantId: string; readonly timelineId: string },
): Promise<string> {
  const { rows } = await client.query(
    "SELECT line::text AS line FROM clockgrove.undo_lines WHERE tenant_id = $1 AND timeline_id = $2 AND line > 0",
    [scope.tenantId, scope.timelineId],
  );
  return lineName(scope.timelineId, (rows[0] as { readonly line: string } | undefined)?.line);
}

/** `readLine`'s name for a line by its number, which a town and a world never taken back lack or have as 0. */
export function lineName(timelineId: string, line: string | null | undefined): string {
  return line === undefined || line === null || line === "0"
    ? timelineId
    : `${timelineId}/line/${line}`;
}

/** Whether the caller has an act to take back in this world now (`docs/protocols/undo.md`). */
export async function mayUndo(
  client: PostgreSqlClient,
  scope: { readonly worldId: string; readonly timelineId: string },
  clock: TimelineClockPolicy,
): Promise<boolean> {
  const { rows } = await client.query("SELECT clockgrove.may_undo($1, $2, $3) AS may", [
    scope.worldId,
    scope.timelineId,
    clockRunsOnItsOwn(clock),
  ]);
  return (rows[0] as { readonly may: boolean }).may;
}

/**
 * The undo someone asks this world's players to agree to, if there is one, as the caller may see it:
 * without who asks when the act was given in secret.
 */
export async function readAskedUndo(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly worldId: string; readonly timelineId: string },
): Promise<
  { readonly undoId: string; readonly askedBy?: string; readonly needsYou: boolean } | undefined
> {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT * FROM clockgrove.asked_undo($1, $2)", [scope.worldId, scope.timelineId]),
  );
  const row = rows[0] as
    | { undo_id: string; asked_by: string | null; needs_you: boolean }
    | undefined;
  return (
    row && {
      undoId: row.undo_id,
      ...(row.asked_by !== null && { askedBy: row.asked_by }),
      needsYou: row.needs_you,
    }
  );
}
