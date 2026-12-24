type Named = { id: string; name: string };
type Suggestion = {
  kind: string;
  exit?: string;
  characterId?: string;
  objectId?: string;
};
type Start<A extends Suggestion> = {
  howTo: string;
  suggestions: readonly A[];
  answer: {
    look: { ok: false } | { ok: true; entities: readonly Named[] };
    people: readonly Named[];
  };
};

function label(
  { kind, exit, characterId, objectId }: Suggestion,
  { look, people }: Start<Suggestion>["answer"],
) {
  switch (kind) {
    case "status":
      return "Check status";
    case "inventory":
      return "Check inventory";
    case "examine":
      return `Examine ${(look.ok && look.entities.find((thing) => thing.id === objectId)?.name) || objectId}`;
    case "move":
      return `Go ${exit}`;
    case "talk":
      return `Talk to ${people.find((person) => person.id === characterId)?.name ?? characterId}`;
    case "shove":
      return `Shove ${people.find((person) => person.id === characterId)?.name ?? characterId}`;
    case "hush":
      return `Ask ${people.find((person) => person.id === characterId)?.name ?? characterId} to keep quiet`;
    case "pickup": {
      const things = look.ok ? look.entities : [];
      return `Pick up ${things.find((thing) => thing.id === objectId)?.name ?? objectId}`;
    }
    case "touch":
      return "Feel around";
    default:
      return kind.charAt(0).toUpperCase() + kind.slice(1);
  }
}

export function sceneText(answer: {
  observation?: string;
  refusal?: { reason: string };
  sounds?: readonly string[];
  look: { description: string };
  outcome: string;
}) {
  return [
    answer.observation,
    answer.refusal?.reason,
    ...(answer.sounds ?? []),
    answer.look.description,
    answer.outcome === "won" && "You have won.",
  ]
    .filter(Boolean)
    .join("\n");
}

type Button = EventTarget & { type: string; textContent: string | null };

export async function mountPlayView<B, A extends Suggestion, R>(
  root: {
    ownerDocument: { createElement(tag: "button"): B & Button };
    replaceChildren(...nodes: string[]): void;
    append(node: B): void;
  },
  start: Start<A>,
  act: (action: A) => Promise<R>,
) {
  root.replaceChildren(start.howTo);
  if (!start.suggestions.length) return;
  // Resolving once ignores a second tap while the first turn is in flight.
  const action = await new Promise<A>((resolve) => {
    for (const suggestion of start.suggestions) {
      const button = root.ownerDocument.createElement("button");
      button.type = "button";
      button.textContent = label(suggestion, start.answer);
      button.addEventListener("click", () => resolve(suggestion), { once: true });
      root.append(button);
    }
  });
  root.replaceChildren();
  return act(action);
}

/** Keep credentials in the call closure, outside the document. */
export function guestAct<R>(
  client: { callTool(input: { name: string; arguments: Record<string, unknown> }): Promise<R> },
  { gameId, token }: { gameId: string; token: string },
) {
  return (action: Suggestion) =>
    client.callTool({ name: "act", arguments: { gameId, token, action } });
}
