import { sha256Hex } from "@clockgrove/kernel";
import {
  type FactProposalPort,
  type MaterialSortPort,
  parseWorldPackLimits,
  type WorldPackPorts,
} from "@clockgrove/world-pack-sdk";
import { createSimulatorPackPorts, type SimulatorPorts } from "../src/genesis.js";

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

/** An author's model behind `<name>_URL`, and `<name>_BUDGET` calls (default 100); unset, none. */
function authorModel(
  environment: Readonly<Record<string, string | undefined>>,
  name: "FACT_PROPOSAL" | "MATERIAL_SORT",
  fetcher: ModelPost,
) {
  const url = environment[`${name}_URL`];
  if (url === undefined || url === "") return undefined;
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed?.protocol !== "https:" && parsed?.protocol !== "http:")
    throw new Error(`${name}_URL must be an http or https URL`);
  const limit = environment[`${name}_BUDGET`];
  const budget = limit === undefined ? 100 : Number(limit);
  if (!/^\d+$/u.test(limit ?? "0") || !Number.isSafeInteger(budget))
    throw new Error(`${name}_BUDGET must be a nonnegative integer`);
  return {
    budget,
    /** POSTs `request` as JSON; a 2xx answer's JSON field `field`, else why there is none. */
    async ask(request: unknown, field: string) {
      try {
        const response = await fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        });
        if (!response.ok) return { failed: `http-${response.status}` };
        const answer: unknown = await response.json();
        return {
          value:
            answer && typeof answer === "object" && Object.hasOwn(answer, field)
              ? (answer as Record<string, unknown>)[field]
              : undefined,
        };
      } catch {
        return { failed: "unreachable" };
      }
    },
  };
}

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
  const model = authorModel(environment, "FACT_PROPOSAL", fetcher);
  return (
    model && {
      budget: model.budget,
      async propose(request) {
        const { failed, value } = await model.ask(request, "values");
        if (failed !== undefined) return { kind: "failed", code: failed };
        return value && typeof value === "object" && !Array.isArray(value)
          ? { kind: "proposed", values: value as Record<string, unknown> }
          : { kind: "failed", code: "no-values" };
      },
    }
  );
}

/**
 * The model `pack build` asks to sort each new material into an element class: `MATERIAL_SORT_URL`
 * is POSTed `{ material, classes: [{ name, means }] }`, and a 2xx answer's `class` is the choice.
 * `MATERIAL_SORT_BUDGET` caps the calls (default 100). Unset, the build sorts nothing.
 */
export function materialSortPort(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher: ModelPost = fetch,
): MaterialSortPort | undefined {
  const model = authorModel(environment, "MATERIAL_SORT", fetcher);
  return (
    model && {
      budget: model.budget,
      async sort(request) {
        const { failed, value } = await model.ask(request, "class");
        if (failed !== undefined) return { kind: "failed", code: failed };
        return typeof value === "string"
          ? { kind: "chosen", label: value }
          : { kind: "failed", code: "no-class" };
      },
    }
  );
}

const configured = cliPorts(process.env);

export const ports: SimulatorPorts = configured.ports;

/** The ports artifacts must be built with for seeding to accept them. */
export const packPorts: WorldPackPorts = configured.packPorts;

/** The ports `pack build` builds with: `packPorts`, asking the configured models. */
export function buildPorts(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher?: ModelPost,
): WorldPackPorts {
  const factProposal = factProposalPort(environment, fetcher);
  const materialSort = materialSortPort(environment, fetcher);
  return {
    ...packPorts,
    ...(factProposal && { factProposal }),
    ...(materialSort && { materialSort }),
  };
}
