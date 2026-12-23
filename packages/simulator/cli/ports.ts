import { sha256Hex } from "@clockgrove/kernel";
import {
  type FactProposalPort,
  parseWorldPackLimits,
  type WorldPackPorts,
} from "@clockgrove/world-pack-sdk";
import { createSimulatorPackPorts, type SimulatorPorts } from "../src/index.js";

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
/** Below this size the pure hash is quicker than a round trip to the platform's WebCrypto. */
const NATIVE_HASH_BYTES = 65_536;

/** SHA-256 as lowercase hex: the same digest, by WebCrypto when the input is large. */
async function sha256(bytes: Uint8Array): Promise<string> {
  if (bytes.length < NATIVE_HASH_BYTES) return sha256Hex(bytes);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  let hex = "";
  for (const byte of digest) hex += HEX[byte];
  return hex;
}

/**
 * The CLI's ports under an environment: `WORLD_PACK_LIMITS`, when set, is the world owner's raise of
 * the pack size limits, applied alike when a pack is built, validated, seeded and run.
 */
export function cliPorts(environment: Readonly<Record<string, string | undefined>>): {
  readonly ports: SimulatorPorts;
  readonly packPorts: WorldPackPorts;
} {
  const raises = environment.WORLD_PACK_LIMITS;
  const ports: SimulatorPorts = {
    sha256,
    ...(raises === undefined ? {} : { packLimits: parseWorldPackLimits(raises) }),
  };
  return { ports, packPorts: createSimulatorPackPorts(ports) };
}

type ModelPost = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The model `pack build` asks for missing plain facts, under an environment: `FACT_PROPOSAL_URL`,
 * when set, is an HTTP endpoint in front of the author's model. Each request is POSTed to it as
 * JSON (`{ subject, kind, name, description, facts }`), and a 2xx answer's JSON `values` object is
 * the proposal; anything else is a failed call. `FACT_PROPOSAL_BUDGET` caps the calls one build
 * makes (default 100). Unset, the build asks nothing.
 */
export function factProposalPort(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher: ModelPost = fetch,
): FactProposalPort | undefined {
  const url = environment.FACT_PROPOSAL_URL;
  if (url === undefined || url === "") return undefined;
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed?.protocol !== "https:" && parsed?.protocol !== "http:")
    throw new Error("FACT_PROPOSAL_URL must be an http or https URL");
  const limit = environment.FACT_PROPOSAL_BUDGET;
  const budget = limit === undefined ? 100 : Number(limit);
  if (!/^\d+$/u.test(limit ?? "0") || !Number.isSafeInteger(budget))
    throw new Error("FACT_PROPOSAL_BUDGET must be a nonnegative integer");
  return {
    budget,
    async propose(request) {
      try {
        const response = await fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        });
        if (!response.ok) return { kind: "failed", code: `http-${response.status}` };
        const answer: unknown = await response.json();
        const values =
          answer && typeof answer === "object" && "values" in answer ? answer.values : undefined;
        return values && typeof values === "object" && !Array.isArray(values)
          ? { kind: "proposed", values: values as Record<string, unknown> }
          : { kind: "failed", code: "no-values" };
      } catch {
        return { kind: "failed", code: "unreachable" };
      }
    },
  };
}

const configured = cliPorts(process.env);

export const ports: SimulatorPorts = configured.ports;

/** The ports artifacts must be built with for seeding to accept them. */
export const packPorts: WorldPackPorts = configured.packPorts;

/** The ports `pack build` builds with: `packPorts`, asking the configured model for facts. */
export function buildPorts(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher?: ModelPost,
): WorldPackPorts {
  const factProposal = factProposalPort(environment, fetcher);
  return factProposal ? { ...packPorts, factProposal } : packPorts;
}
