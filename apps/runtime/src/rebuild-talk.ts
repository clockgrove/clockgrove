import {
  type ArtifactStore,
  type GenesisBirth,
  type RuntimeAuthorizationContext,
  renderPrompt,
} from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import {
  type PostgreSqlClient,
  PostgreSqlContextManifests,
  PostgreSqlConversationStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import type { RerunSource } from "./rerun-source.js";

export async function rebuildTalk(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  source: Extract<RerunSource, { feature: "talk" }>,
  birth: GenesisBirth,
): Promise<typeof source.request | null> {
  const found = await withClientTransaction(client, { authorization }, () =>
    new PostgreSqlContextManifests(client).find(scope, { runId: source.runId }),
  );
  if (!found?.participant) return null;
  const { manifest } = found;
  const actor = birth.state.entities.find((entity) => entity.objectId === manifest.actorId);
  const [message] = source.request.messages;
  if (!actor || !message || source.request.messages.length !== 1) return null;
  const replay = await new PostgreSqlConversationStore(client, artifacts).replayContext(
    authorization,
    scope,
    manifest,
    { style: actor.personality?.communicationStyle },
  );
  if (!replay?.rebuilt) return null;
  // The first JSON line is the governed prompt. Tool evidence, catalog and scene-dependent
  // framing stay frozen at the model step, even across later turns and journal writes.
  const [line] = message.text.split("\n", 1);
  if (!line?.startsWith("{")) return null;
  const { model, sessionId, caretakerMessages, withheld } = JSON.parse(line) as {
    model: string;
    sessionId: string;
    caretakerMessages: number;
    withheld?: number;
  };
  const header = { model, sessionId, caretakerMessages };
  // A successful empty retrieval and no retrieval have identical manifest entries.
  // Only the former records a zero disclosure count in the prompt.
  const render = (context: typeof replay.context) =>
    renderPrompt(
      header,
      withheld === 0 && context.withheld === undefined ? { ...context, withheld: 0 } : context,
    );
  if (render(replay.context) !== line) return null;
  return {
    ...source.request,
    messages: [{ ...message, text: render(replay.rebuilt) + message.text.slice(line.length) }],
  };
}
