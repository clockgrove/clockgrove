import { ContractDecodeError, string } from "./validation.js";

/** UTF-8 byte limit for stored IDs (inspector and conversations, 0022 and 0031). */
export const MAX_ID_OCTETS = 1024;
const encoder = new TextEncoder();

/** A stored ID, reserving space for any suffix that the writer will append. */
export function boundedId(value: unknown, path: string, suffix = ""): string {
  const id = string(value, path);
  if (id.trim() !== id || encoder.encode(id + suffix).length > MAX_ID_OCTETS)
    throw new ContractDecodeError(path, "ID length out of range");
  return id;
}
