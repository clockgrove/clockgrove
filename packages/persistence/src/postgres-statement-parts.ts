import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

/**
 * The most bytes of values one statement of a world command carries, however many decisions the
 * command holds. Decision (issue 2297): 1 MiB, above the 16-decision chunk an alarm sends, which so
 * stays one statement, and small beside a Worker's 128 MB.
 */
export const MAX_STATEMENT_BYTES = 1024 * 1024;

/** A piece leaves room for the name it is sent under. */
const PIECE_BYTES = MAX_STATEMENT_BYTES - 1024;

const utf8 = new TextEncoder();

const bytesOf = (value: unknown): number =>
  typeof value === "string"
    ? utf8.encode(value).byteLength
    : value instanceof Uint8Array
      ? value.byteLength
      : 0;

/** `text` cut into pieces of at most `PIECE_BYTES` UTF-8 bytes, no character cut in two. */
function pieces(text: string): string[] {
  const bytes = utf8.encode(text);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const cut: string[] = [];
  for (let start = 0; start < bytes.length; ) {
    let end = Math.min(start + PIECE_BYTES, bytes.length);
    // A byte 10xxxxxx continues the character before it.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    cut.push(decoder.decode(bytes.subarray(start, end)));
    start = end;
  }
  return cut;
}

/** Whether these values are too many bytes for one statement. */
export const needsParts = (values: readonly unknown[]): boolean =>
  values.reduce<number>((sum, value) => sum + bytesOf(value), 0) > MAX_STATEMENT_BYTES;

/**
 * `client.query(statement, values)` in the caller's open transaction, no statement of it carrying
 * more than `MAX_STATEMENT_BYTES`. Values within it go in the one statement. Otherwise its longest
 * texts go ahead in pieces, as settings only this transaction sees, and the statement joins them
 * where it names them: `$n` in it must stand where any text expression can.
 */
export async function queryInParts(
  client: PostgreSqlClient,
  statement: string,
  values: readonly unknown[],
): Promise<{ readonly rows: readonly unknown[] }> {
  let text = statement;
  const sent = [...values];
  const parts: { text: string; values: string[] }[] = [];
  while (needsParts(sent)) {
    const longest = sent.reduce<number>(
      (best, value, index) => (bytesOf(value) > bytesOf(sent[best]) ? index : best),
      0,
    );
    const value = sent[longest];
    if (typeof value !== "string") throw new TypeError("only text is sent in parts");
    const first = parts.length;
    for (const piece of pieces(value))
      parts.push({
        text: "SELECT set_config('clockgrove.part_' || $1::text, $2, true) IS NULL",
        values: [String(parts.length), piece],
      });
    sent[longest] = `${first}-${parts.length - 1}`;
    const range = `$${longest + 1}::text`;
    text = text.replace(
      new RegExp(`\\$${longest + 1}(?!\\d)(::text)?`, "gu"),
      () =>
        `(SELECT string_agg(current_setting('clockgrove.part_' || n), '' ORDER BY n)
            FROM generate_series(split_part(${range}, '-', 1)::integer,
                                 split_part(${range}, '-', 2)::integer) AS n)`,
    );
  }
  if (parts.length && client.queryWithParts) return client.queryWithParts(parts, text, sent);
  for (const part of parts) await client.query(part.text, part.values);
  return client.query(text, sent);
}

/** One statement that is its own transaction, or one transaction of `queryInParts` when too long. */
export function statementInParts(
  client: PostgreSqlClient,
  statement: string,
  values: readonly unknown[],
): Promise<{ readonly rows: readonly unknown[] }> {
  if (!needsParts(values)) return client.query(statement, values);
  // A single Sync already makes the settings and their consumer one implicit
  // transaction. Only drivers that send parts separately need BEGIN and COMMIT.
  return client.queryWithParts
    ? queryInParts(client, statement, values)
    : withClientTransaction(client, {}, () => queryInParts(client, statement, values));
}
