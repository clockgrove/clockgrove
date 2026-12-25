// package-export: *

import { sha256Hex } from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";

/** Fingerprints are sums of row digests modulo the SHA-256 width, so row order never matters. */
export const FINGERPRINT_MODULUS = 1n << 256n;

/** SHA-256 of the canonical bytes of `[table, key, value]`, as an unsigned 256-bit integer. */
export function rowDigest(table: string, key: string, value: unknown): bigint {
  return BigInt(`0x${sha256Hex(canonicalBytes([table, key, value]))}`);
}

/** `sum` modulo 2^256 as 64 lowercase hex characters. */
export function fingerprintHex(sum: bigint): string {
  return (((sum % FINGERPRINT_MODULUS) + FINGERPRINT_MODULUS) % FINGERPRINT_MODULUS)
    .toString(16)
    .padStart(64, "0");
}

/** The fingerprint of a whole set of rows, computed from scratch. */
export function fingerprintOfRows(
  rows: Iterable<readonly [table: string, key: string, value: unknown]>,
): string {
  let sum = 0n;
  for (const [table, key, value] of rows)
    sum = (sum + rowDigest(table, key, value)) % FINGERPRINT_MODULUS;
  return fingerprintHex(sum);
}
