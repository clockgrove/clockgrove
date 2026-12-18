import { CanonicalNodeError, decodeCanonicalNode } from "@clockgrove/contracts";
import { CANONICAL_ENCODING_VERSION } from "@clockgrove/kernel";

export {
  type CanonicalNode,
  CanonicalNodeError,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/contracts";

/** Decode the versioned, canonical bytes retained by the runtime for a policy artifact or evaluation. */
export function decodeCanonicalDocument(bytes: Uint8Array | string): unknown {
  const text =
    typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const wrapper: unknown = JSON.parse(text);
  if (!Array.isArray(wrapper) || wrapper.length !== 2 || wrapper[0] !== CANONICAL_ENCODING_VERSION)
    throw new CanonicalNodeError("unsupported canonical document");
  return decodeCanonicalNode(wrapper[1]);
}
