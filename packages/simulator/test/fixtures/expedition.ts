import { join } from "node:path";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
  type VisitorPolicy,
} from "@clockgrove/world-pack-sdk";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameIssuer,
  seedGenesis,
} from "../../src/index.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { sha256Hex } from "./lamp-hall.js";

type World = ReturnType<typeof createPrivateGameWorld>;

export async function loadExpedition(): Promise<{
  issuer: GameIssuer;
  policy: VisitorPolicy;
  bind: (input?: VisitorPolicy) => World;
  expedition: ReturnType<World["expedition"]>;
}> {
  const { source } = await loadPack(join(WORLDS_ROOT, "fixture", "expedition"));
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const spaceDefinitions = validated.value.spaces;
  const issuer = { issue: () => ({ gameId: "game-1", guestId: "guest-1" }) };
  const state = seeded.value.bundle.state;
  function bind(input = policy) {
    return createPrivateGameWorld({ state, policy: { ...input, spaceDefinitions } }, issuer);
  }
  return { issuer, policy, bind, expedition: bind().expedition(issuer) };
}
