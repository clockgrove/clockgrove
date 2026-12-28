type Action = { kind: string; exit?: string; target?: string };
type Speech = { speaker: { name: string }; kind: string; text: string };
type Perceptions = {
  items?: readonly ({ text: string } | { speech: Speech })[];
  perceived?: readonly string[];
  speech?: readonly Speech[];
};

function quote({ speaker, kind, text }: Speech) {
  if (kind === "emote") return `${speaker.name} ${text}`;
  return `${speaker.name} ${kind === "whisper" ? "whispers" : "says"}, “${text}”`;
}

export function perceptionText({ items, perceived, speech }: Perceptions) {
  // Ordered items already include the descriptions and dialogue, including private news.
  const lines = items?.length
    ? items.map((item) => ("speech" in item ? quote(item.speech) : item.text))
    : [...(perceived ?? []), ...(speech ?? []).map(quote)];
  return lines.join("\n");
}

type View = Perceptions & {
  look: {
    place: { name: string; description: string };
    light?: string;
    heard?: readonly { text: string }[];
    lightLeft?: { name: string; left: number; capacity: number };
    things: readonly { id: string; name: string; description?: string }[];
  };
  may: { act: readonly Action[] };
};

export function outcomeText(outcome?: {
  status: string;
  examined?: { text: string };
  scoreChanges?: readonly { worth: number; says: string }[];
  reason?: string;
  text?: string;
}) {
  const result = outcome?.examined?.text ?? outcome?.reason ?? outcome?.text ?? outcome?.status;
  if (!outcome?.scoreChanges?.length) return result;
  return [
    result,
    ...outcome.scoreChanges.map(({ worth, says }) => `${worth > 0 ? "+" : ""}${worth} ${says}`),
  ].join("\n");
}

export function sceneText(view: View, outcome?: Parameters<typeof outcomeText>[0]) {
  const { name, description } = view.look.place;
  const { heard, lightLeft } = view.look;
  return [
    outcomeText(outcome),
    perceptionText(view),
    name,
    description,
    ...(view.look.light === "dark"
      ? view.look.things.map((thing) => [thing.name, thing.description].filter(Boolean).join(" — "))
      : []),
    ...(heard ?? []).map(({ text }) => text),
    lightLeft && `${lightLeft.name}: ${lightLeft.left} of ${lightLeft.capacity} left.`,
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
  const choices = new Map<Action, string>();
  for (const action of view.may.act) {
    if (action.kind === "go" && action.exit) choices.set(action, `Go ${action.exit}`);
    if (action.kind === "examine") {
      const thing = view.look.things.find(({ id }) => id === action.target);
      if (thing) choices.set(action, `Examine ${thing.name}`);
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

const guestKey = "clockgrove.play.guest";

export function rememberGuest(token: string) {
  sessionStorage.setItem(guestKey, token);
}

export async function openPlayView<R>(
  client: {
    callTool(request: { name: string; arguments: Record<string, string> }): Promise<R>;
  },
  read: (result: R) => View & { token: string; howTo?: string; personaId: string },
) {
  const token = sessionStorage.getItem(guestKey);
  const view = read(
    await client.callTool(
      token ? { name: "play_join", arguments: { token } } : { name: "play_start", arguments: {} },
    ),
  );
  rememberGuest(view.token);
  return view;
}

/** Keep credentials in the call closure, outside the document. */
export function guestAct<R>(
  client: { callTool(input: { name: string; arguments: Record<string, unknown> }): Promise<R> },
  token: string,
) {
  return (action: Action) => client.callTool({ name: "play_act", arguments: { token, action } });
}
