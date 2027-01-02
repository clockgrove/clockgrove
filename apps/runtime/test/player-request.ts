type Fields = Record<string, unknown>;

/** Journey shorthand for issuing a typed act or inspecting one part of a look. */
export function playerRequest(kind: string, fields: Fields) {
  if (kind === "scene") return { name: "play_look", arguments: fields };
  const { token, key, ticket, presents, ...details } = fields;
  if (kind === "plot") return { name: "play_look", arguments: { token, plot: details } };
  if (kind === "provenance") {
    const { target, ...page } = details;
    return { name: "play_why", arguments: { token, thing: target, ...page } };
  }
  if (kind.startsWith("play_") || ["use_pass", "make_pass", "news", "gazette"].includes(kind))
    return { name: kind, arguments: fields };
  const action = kind === "action" ? details : { kind, ...details };
  if (typeof action.kind === "string" && /^undo(?:-|$)/u.test(action.kind)) {
    const [, choice] = action.kind.split("-");
    return {
      name: "play_undo",
      arguments: {
        token,
        key,
        ...(choice === "save" || choice === "return"
          ? { point: choice }
          : { answer: choice, undoId: action.undoId }),
      },
    };
  }
  if (kind === "action" && action.kind === "play") action.kind = "play-piece";
  return { name: "play_act", arguments: { token, key, ticket, presents, action } };
}

export function playerValue(kind: string, text: string) {
  const value = JSON.parse(text);
  if (kind === "plot" && value.plot) return value.plot;
  if (kind === "scene" && value.look)
    return { ...value.look, perceived: value.perceived, speech: value.speech, items: value.items };
  return value;
}
