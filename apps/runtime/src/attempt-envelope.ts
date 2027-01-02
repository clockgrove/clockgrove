import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
// A takeover needs the original envelope (including its command id and revision). The
// request digest has already matched before we put the retrying player's words back.
export function attemptEnvelope(bytes: string, retry?: string) {
  if (!bytes.includes("visitor.referee")) return bytes;
  const envelope = JSON.parse(bytes);
  const command = decodeCanonicalNode(envelope.command) as {
    type: string;
    payload: { schemaVersion: number; action: string | null };
  };
  if (command.type !== "visitor.referee") return bytes;
  const args = retry === undefined ? undefined : JSON.parse(retry);
  const action = args?.text ?? args?.words ?? args?.action?.text ?? null;
  if (retry !== undefined && typeof action !== "string") return "";
  return JSON.stringify({
    ...envelope,
    command: encodeCanonicalNode({
      ...command,
      payload: {
        schemaVersion: command.payload.schemaVersion,
        action,
        ...(args?.toolId !== undefined || args?.targetId !== undefined
          ? {
              onlyNamed: true,
              ...(args.toolId !== undefined && { toolId: args.toolId }),
              ...(args.targetId !== undefined && { targetId: args.targetId }),
            }
          : {}),
        ...((args?.confirm ?? args?.action?.confirm) !== undefined && {
          confirmCommandId: args.confirm ?? args.action.confirm,
        }),
      },
    }),
  });
}

// Only a newly built MCP envelope can reuse this exchange's authorized visitor context.
export const freshAttempts = new WeakMap<
  Request,
  (type: string, payload: Record<string, unknown>) => Promise<void>
>();

// Keep the selected line local to the submitting guest. Command receipts omit speech.
export interface AttemptDetails {
  text?: string;
  nextAct?: number;
  // Automatic resends of the same bytes share the first attempt's deadline.
  check?: Promise<Readonly<{ text: string; resource: string }> | undefined>;
}
export const attemptSpeech = new WeakMap<Request, AttemptDetails>();

export const visitorContexts = new WeakMap<
  object,
  { token: string; context: Record<string, unknown> }
>();
export const isWordsCommand = (type: unknown) => type === "visitor.referee";
