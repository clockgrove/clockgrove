import { canonicalBytes } from "@clockgrove/application";
import type { WorldCommandInput } from "./world-commands.js";

/** Receipt identity includes authenticated principal and epoch preconditions, independently of grants. */
export function worldCommandBytes(input: WorldCommandInput, principalId: string): Uint8Array {
  return canonicalBytes({
    schemaVersion: 1,
    // The room asked for, wherever its place is run: a request is sealed alike before and after that
    // is looked up.
    scope: input.room === undefined ? input.scope : { ...input.scope, spaceId: input.room },
    epochs: input.epochs,
    ...(input.removePlayer && { removePlayer: input.removePlayer }),
    command: input.command,
    ...(input.effect === undefined ? {} : { effect: input.effect }),
    principalId,
    ...(input.mcpClientId === undefined ? {} : { mcpClientId: input.mcpClientId }),
    ...(input.capturedWeather === true ? { capturedWeather: true } : {}),
    ...(input.previewStep ? { previewStep: input.previewStep } : {}),
  });
}
