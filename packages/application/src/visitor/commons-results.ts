import { sentenceName } from "@clockgrove/contracts";
import { type CommonsFact, guestLabel } from "@clockgrove/domain";
import { knownVisitorItem, visitorItemById, visitorsOf } from "@clockgrove/kernel";
import type { VisitorAct } from "./act.js";

export function knownThing(act: VisitorAct, id: string, initial = false) {
  const item = visitorItemById(act.policy, id);
  const view = item && knownVisitorItem(act.policy, act, item);
  return view ? sentenceName(view, initial) : initial ? "The item" : "the item";
}

export function playerName(act: VisitorAct, id: string) {
  return visitorsOf(act.state).using(id)[0]?.playerName ?? guestLabel(id) ?? "the other player";
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export const commonsResults = {
  claim: (place: string) => `You claimed ${place}.`,
  keep: (place: string) => `You renewed your claim on ${place}.`,
  release: (place: string) => `You gave up your claim on ${place}.`,
  build: (place: string) => `You built ${place}.`,
  describe: (place: string) => `You updated the description of ${place}.`,
  share: (place: string, who: string) => `You shared ownership of ${place} with ${who}.`,
  exclude: (place: string, who: string) => `You barred ${who} from ${place}.`,
  unexclude: (place: string, who: string) => `You lifted the ban on ${who} at ${place}.`,
  access: (place: string, open: boolean, n: number) =>
    open
      ? `You opened ${place} to everyone.`
      : `You made ${place} invitation-only with ${count(n, "guest")} on the list.`,
  make: (name: string, materials: string) =>
    `You made one ${name}${materials ? ` using ${materials}` : ""}.`,
  name: (old: string, name: string) => `You gave ${old} the name ${name}.`,
  propose: (setting: string, option: string) => `You proposed ${option} for ${setting}.`,
  vote: (setting: string, option: string, choice: string, outcome: string) =>
    `You voted ${choice} on ${option} for ${setting}, and the proposal ${outcome === "open" ? "remains open" : outcome}.`,
  "tell-vote": (who: string, option: string) => `You asked ${who} to vote for ${option}.`,
  "game-start": (game: string) => `You started a game of ${game}.`,
  "game-invite": (game: string, n: number) => `You invited ${count(n, "player")} to play ${game}.`,
  "game-join": (game: string) => `You joined ${game}.`,
  "game-pass": (game: string) => `You passed your turn in ${game}.`,
  "game-give-up": (game: string) => `You gave up in ${game}.`,
  "game-agree": (game: string) => `You agreed to end ${game}.`,
  "game-account": (game: string) => `You submitted your final account for ${game}.`,
  "game-hint": (game: string, n: number) =>
    `You took a hint costing ${count(n, "point")} in ${game}.`,
  "game-orders": (game: string, round: number, n: number) =>
    `You sealed ${count(n, "order")} for round ${round} of ${game}.`,
  "game-choose": (game: string, round: number) =>
    `You sealed your choice for round ${round} of ${game}.`,
  "game-withdraw": (game: string, round: number) =>
    `You withdrew your orders for round ${round} of ${game}.`,
  "own-claim": (name: string) => `You claimed ${name}.`,
  "own-keep": (name: string) => `You renewed your claim on ${name}.`,
  "own-release": (name: string) => `You gave up your claim on ${name}.`,
  "own-allow": (name: string, who: string) => `You gave ${who} permission to use ${name}.`,
  "own-disallow": (name: string, who: string) => `You withdrew ${who}’s permission to use ${name}.`,
  lay: (n: number, face: string) => `You laid ${count(n, "piece")} face ${face}.`,
  "draw-card": () => "You drew one card.",
  play: (piece: string) => `You played ${piece}.`,
  show: (piece: string, who: string) => `You showed ${piece} to ${who}.`,
  pass: (piece: string, who: string) => `You passed ${piece} to ${who}.`,
  lift: (name: string, raised: boolean) =>
    raised ? `You lifted ${name} together.` : `You asked for help lifting ${name}.`,
  "hold-for": (name: string) => `You got help holding ${name}.`,
  "ask-hold": (name: string, agreed: boolean) =>
    agreed ? `Someone took ${name} to hold for you.` : `You asked someone to hold ${name}.`,
  "accept-hold": (name: string) => `You took ${name} to hold for someone else.`,
  "decline-hold": (name: string) => `You declined to hold ${name}.`,
  "end-hold": (name: string, result: string) =>
    result === "withdrawn"
      ? `You withdrew your request to hold ${name}.`
      : `You ended the arrangement and ${name} was ${result === "returned" ? "returned" : "set down"}.`,
  "leg-up": (exit: string) => `You asked for a leg up at ${exit}.`,
  steady: (exit: string) => `You asked for a steadying hand at ${exit}.`,
  "hold-open": (exit: string) => `You asked someone to hold ${exit} open.`,
  accept: (task: string) => `You agreed to help ${task}.`,
  decline: (task: string) => `You declined to help ${task}.`,
  "let-go": (what: string) => `You let go of ${what}.`,
};

export function commonsText(act: VisitorAct, fact: CommonsFact) {
  const result = commonsResults;
  const place =
    "spaceId" in fact
      ? (act.policy.spaces.find((s) => s.id === fact.spaceId)?.name ?? "the place")
      : "";
  switch (fact.action) {
    case "claim":
    case "keep":
    case "release":
      return result[fact.action](place);
    case "build":
    case "describe":
      return result[fact.action](fact.name);
    case "name": {
      const old = act.state.commons?.objects.find((item) => item.objectId === fact.objectId)?.name;
      return result.name(old ?? "the item", fact.name);
    }
    case "share":
      return result.share(place, playerName(act, fact.sharedWith));
    case "exclude":
    case "unexclude":
      return result[fact.action](place, playerName(act, fact.targetId));
    case "access":
      return result.access(place, fact.entry === "open", fact.admitted.length);
    case "make":
      return result.make(
        fact.name,
        fact.consumed.map((m) => `${m.quantity} ${m.material}`).join(", "),
      );
    case "tell-vote":
    case "propose":
    case "vote": {
      const settingId =
        fact.action === "tell-vote"
          ? act.state.commons?.proposals.find((p) => p.proposalId === fact.proposalId)?.settingId
          : fact.settingId;
      const setting = act.policy.commons?.settings.find((s) => s.id === settingId);
      const name = setting?.name ?? "the proposal";
      const option = setting?.options.find((o) => o.id === fact.optionId)?.label ?? fact.optionId;
      if (fact.action === "tell-vote")
        return result["tell-vote"](knownThing(act, fact.residentId), option);
      return fact.action === "propose"
        ? result.propose(name, option)
        : result.vote(name, option, fact.choice, fact.outcome);
    }
  }
}
