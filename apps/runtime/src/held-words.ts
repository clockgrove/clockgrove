const encoder = new TextEncoder();

/**
 * The id that stands in the journal for words that can be erased (issue 1932): a keyed HMAC-SHA-256
 * of the command's id and the words, as 64 hex characters. An exact retry has the same id, and the
 * same command ID with other words has another, so the journal refuses it as reused. Keyed, so that
 * nobody without the secret can test a guess at erased words against it.
 */
export function heldWordsId(secret: string) {
  let key: Promise<CryptoKey> | undefined;
  return async (kind: "writing" | "attempt", commandId: string, words: string): Promise<string> => {
    key ??= crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const named = JSON.stringify(["clockgrove/held-words/v1", kind, commandId, words]);
    const mac = await crypto.subtle.sign("HMAC", await key, encoder.encode(named));
    return Buffer.from(mac).toString("hex");
  };
}
