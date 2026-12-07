import { decodeOpaqueId, type ObjectId } from "../ids.js";
import {
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "../validation.js";

/** Owner decision (#559): one source contributes at most this many extraction proposals. */
export const GRAPH_MAX_SOURCE_PROPOSALS = 512;

export interface GraphExtractionSource {
  readonly sourceHash: string;
  readonly extractor: string;
  readonly extractorVersion: string;
  /** The full text has an undefined page key. PDF pages are numbered from one. */
  readonly pageByteLengths: ReadonlyMap<number | undefined, number>;
}

export interface GraphSourceSpan {
  readonly page?: number;
  readonly byteStart: number;
  readonly byteEnd: number;
}

export type GraphProposalContent =
  | { readonly kind: "claim"; readonly statement: string }
  | { readonly kind: "identity-link"; readonly mention: string; readonly targetId: ObjectId };

export interface GraphExtractionProposal {
  readonly proposalId: string;
  readonly sourceHash: string;
  readonly extractor: string;
  readonly extractorVersion: string;
  readonly span: GraphSourceSpan;
  /** Basis points, as for cognitive-event confidence. */
  readonly confidence: number;
  readonly content: GraphProposalContent;
}

function sourceSpan(value: unknown, source: GraphExtractionSource, path: string): GraphSourceSpan {
  const span = record(value, path);
  exactKeys(span, ["byteStart", "byteEnd"], ["page"], path);
  const page = "page" in span ? nonNegativeInteger(span.page, `${path}.page`) : undefined;
  const byteStart = nonNegativeInteger(span.byteStart, `${path}.byteStart`);
  const byteEnd = nonNegativeInteger(span.byteEnd, `${path}.byteEnd`);
  const length = source.pageByteLengths.get(page);
  if (page === 0 || length === undefined || byteStart >= byteEnd || byteEnd > length)
    throw new ContractDecodeError(path, "expected a nonempty byte range within the cited text");
  return freeze({ ...(page === undefined ? {} : { page }), byteStart, byteEnd });
}

function proposalContent(value: unknown, path: string): GraphProposalContent {
  const content = record(value, path);
  const kind = literal(content.kind, ["claim", "identity-link"] as const, `${path}.kind`);
  if (kind === "claim") {
    exactKeys(content, ["kind", "statement"], [], path);
    return freeze({ kind, statement: string(content.statement, `${path}.statement`) });
  }
  exactKeys(content, ["kind", "mention", "targetId"], [], path);
  return freeze({
    kind,
    mention: string(content.mention, `${path}.mention`),
    targetId: decodeOpaqueId(content.targetId, "ObjectId", `${path}.targetId`),
  });
}

/** Attribute model outputs using the ingestion caller's source and extractor, never model-supplied metadata. */
export async function decodeGraphExtractionProposals(
  value: unknown,
  source: GraphExtractionSource,
): Promise<readonly GraphExtractionProposal[]> {
  const path = "graphExtraction.proposals";
  if (!Array.isArray(value) || value.length > GRAPH_MAX_SOURCE_PROPOSALS)
    throw new ContractDecodeError(path, `expected at most ${GRAPH_MAX_SOURCE_PROPOSALS} proposals`);
  const { sourceHash, extractor, extractorVersion } = source;
  if (!/^[0-9a-f]{64}$/u.test(sourceHash))
    throw new ContractDecodeError("sourceHash", "expected a lowercase SHA-256 hex digest");
  string(extractor, "extractor");
  string(extractorVersion, "extractorVersion");
  const identities = new Set<string>();
  const proposals: GraphExtractionProposal[] = [];
  for (const [index, item] of value.entries()) {
    const at = `${path}[${index}]`;
    const input = record(item, at);
    exactKeys(input, ["span", "confidence", "content"], [], at);
    const span = sourceSpan(input.span, source, `${at}.span`);
    const confidence = nonNegativeInteger(input.confidence, `${at}.confidence`);
    if (confidence > 10_000)
      throw new ContractDecodeError(`${at}.confidence`, "expected at most 10000 basis points");
    const content = proposalContent(input.content, `${at}.content`);
    const key = JSON.stringify([
      sourceHash,
      span.page ?? null,
      span.byteStart,
      span.byteEnd,
      extractorVersion,
    ]);
    if (identities.has(key)) throw new ContractDecodeError(at, "duplicate proposal identity");
    identities.add(key);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const proposalId = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    proposals.push(
      freeze({ proposalId, sourceHash, extractor, extractorVersion, span, confidence, content }),
    );
  }
  return freeze(proposals);
}
