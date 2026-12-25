import { ContractDecodeError, exactKeys, record } from "@clockgrove/contracts";

/** The world's owner reads every hand held unseen. The journal records each read (`HoldingsRead`). */
export const READ_HOLDINGS = "ReadHoldings";

export function decodeReadHoldings(value: unknown): void {
  const payload = record(value, "payload");
  exactKeys(payload, ["schemaVersion"], [], "payload");
  if (payload.schemaVersion !== 1)
    throw new ContractDecodeError("payload.schemaVersion", "expected 1");
}
