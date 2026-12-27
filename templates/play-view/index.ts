type Action = { kind: string; exit?: string; target?: string };
type View = {
  look: {
    place: { name: string; description: string };
    things: readonly { id: string; name: string }[];
  };
  may: { act: readonly Action[] };
};

export function sceneText(
  view: View,
  outcome?: {
    status: string;
    examined?: { text: string };
    reason?: string;
    text?: string;
  },
) {
  const { name, description } = view.look.place;
  return [
    outcome?.examined?.text ?? outcome?.reason ?? outcome?.text ?? outcome?.status,
    name,
    description,
  ]
    .filter(Boolean)
    .join("\n");
}

type Button = EventTarget & { type: string; textContent: string | null };

export async function mountPlayView<B, R>(
  root: {
    ownerDocument: { createElement(tag: "button"): B & Button };
    replaceChildren(...nodes: string[]): void;
    append(node: B): void;
  },
  view: View,
  act: (action: Action) => Promise<R>,
) {
  root.replaceChildren();
  // Some acts are templates. Only offer choices whose operands we can supply.
  const choices = new Map<Action, string>();
  for (const action of view.may.act) {
    if (action.kind === "go" && action.exit) choices.set(action, `Go ${action.exit}`);
    if (action.kind === "examine") {
      for (const { id, name } of view.look.things)
        choices.set({ kind: "examine", target: id }, `Examine ${name}`);
    }
    if (action.kind === "listen") choices.set(action, "Listen");
    if (action.kind === "touch") choices.set(action, "Feel around");
    if (action.kind === "wait") choices.set(action, "Wait");
  }
  if (!choices.size) return;
  // Resolving once ignores a second tap while the first turn is in flight.
  const action = await new Promise<Action>((resolve) => {
    for (const [choice, label] of choices) {
      const button = root.ownerDocument.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", () => resolve(choice), { once: true });
      root.append(button);
    }
  });
  root.replaceChildren();
  return act(action);
}

/** Keep credentials in the call closure, outside the document. */
export function guestAct<R>(
  client: { callTool(input: { name: string; arguments: Record<string, unknown> }): Promise<R> },
  token: string,
) {
  return (action: Action) => client.callTool({ name: "play_act", arguments: { token, action } });
}
