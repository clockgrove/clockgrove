import type { ReplySource } from "./reply-sources.js";

/**
 * What a character may say with no source (`docs/protocols/answer-grounding.md`): talk that says
 * nothing of the world. Each way of saying so is listed here, in words that are listed too, so that
 * whatever is not known to claim nothing is taken for a claim. It reads English.
 */
export interface TalkContext {
  /** What the character was asked. */
  readonly input: string;
  /** What it perceives, by the labels a question or a greeting may name. */
  readonly names?: readonly string[];
  /** Its own names, which are its own to say. */
  readonly own?: readonly string[];
}

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/u));
const plain = (text: string) => text.replace(/[‘’]/gu, "'").replace(/\s+/gu, " ").trim();

/** The words of a text, lowercase, with a name's dots, hyphens and underscores read as spaces. */
export const wordsOf = (text: string): string[] =>
  plain(text)
    .toLowerCase()
    .match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu) ?? [];

/** The sentences of a text, in one pass. */
export function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?…]["'”’)]?)\s+|\n/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");
}

/** The words a listed way of talking may hold besides its own. None says that something happened. */
const TALK =
  setOf(`i me my mine myself you your yours yourself we us our ours it that this these a an the
  and or of for to with by in on at about if so too then now later soon again here there today tonight
  tomorrow more any anything something some one else what which who how when where why can could will
  would shall should may might do does be am is are please like want need wish help ask tell talk speak
  say hear listen know think mean word words question questions answer name change time moment minute
  while day trade deal offer favour thing things way sure ready well good fair kind little bit much very
  really just only back come go wait stay sit rest look see show give take bring buy sell share open
  close keep meet find try let follow walk happy glad`);
const DO =
  setOf(`help ask show give take bring fetch wait stay listen try do sell buy trade share teach
  come go walk follow meet think look open close note keep answer talk speak leave sit rest`);
/** What it may tell another to do with no more said before it. `Open.` may be how a thing is. */
const BID =
  /^(?:come|go|wait|stay|sit|ask|tell|listen|look|follow|try|speak|take|bring|give) (.+)$/iu;
/** Words about the talk itself, which one of `ABOUT` must anchor. */
const ITSELF =
  setOf(`i am a an the model model-backed ai world actor character and this our conversation
  talk chat is not private aloud we you both speak speaking anyone everyone near nearby can hear remember
  me us what say only two answer`);
const ABOUT = setOf("model model-backed ai actor conversation chat private aloud");

const GREETING = String.raw`good (?:day|morning|evening|afternoon|night)(?: to you)?|hello(?: there| again)?|hi(?: there)?|hey|greetings|welcome(?: back| to you)?|farewell|goodbye|bye|see you(?: again| soon| later)?|thank you(?: kindly| very much| for (?:that|asking|coming|(?:your|the) (?:help|time|kindness|words|offer|question)))?|thanks(?: for (?:that|asking|coming))?|(?:and )?(?:the same )?to you(?: too)?|and you`;
const COURTESY = String.raw`${GREETING}|you(?:'re| are) welcome|please(?: do)?|(?:i(?:'m| am) )?(?:so |very )?sorry(?: to hear that| about that| for that)?|pardon(?: me)?|excuse me|gladly|with pleasure|my pleasure|take care|safe travels|(?:nice|glad|good) to (?:meet|see) you(?: too)?|as you (?:like|wish)|no (?:trouble|problem)(?: at all)?`;
/** Said around the rest, and an answer when said alone: `Now.` */
const AROUND = "oh|ah|hm+|well|now|friend|stranger|traveller|neighbour|keeper|sir|madam";
const courtesy = new RegExp(String.raw`^(?:${COURTESY}|${AROUND})(?=$|[ ,.!;…])`, "iu");
const around = new RegExp(`^(?:${AROUND})$`, "iu");
const greeting = new RegExp(String.raw`^(?:${GREETING})$`, "iu");

const UNKNOWING =
  /^(?:i (?:really |honestly )?(?:don't|do not|can't|cannot|couldn't|could not|wouldn't) (?:really )?(?:know|say|tell|remember|recall)|i(?:'m| am) not (?:sure|certain)|i(?:'ve| have) (?:heard|seen) nothing|i know nothing|i have no idea)(?= |$)/iu;
const UNKNOWN_OF =
  /^(?: (?:you|yet|for sure|that|it|anything|any|more|of|about|who|what|where|when|why|how|if|whether)(?: [^,;:—–-]*)?)?$/iu;

/** What happened, or how a thing is: a clause that claims. */
const FINITE =
  /(?:^|[^\p{L}'])(?:is|are|was|were|has|have|had|did|does|do|isn't|aren't|wasn't|weren't|hasn't|because|since|\p{L}+'(?:s|re|ve|d)|\p{L}+[^e\P{L}]ed|agreed|took|taken|stole|stolen|gave|given|came|went|gone|left|told|said|broke|broken|hid|hidden|kept|brought|bought|sold|found|lost|made|held|ran|fell|died|dead|sent|met|got|built|burnt|saw|seen|heard|knew|known)(?![\p{L}'])/iu;

const OFFER =
  /^(?:i(?:'ll| will| can| could|'d be glad to| would be glad to)|let me|let us|let's|we can|we could|shall we|please|(?:i )?(?:can't|cannot|can not|won't|will not)(?: ever)?) (?:gladly |happily |then )?(\p{L}+)( .*)?$/iu;
const FEELING =
  /^i(?:'m| am) (?:very |quite |so )?(?:well|fine|glad|happy|grateful|listening)(?: to (?:help|hear that|see you|meet you))?$/iu;
const NOTED =
  /^i(?:'ve| have|'ll| will)? (?:understand|understood|see|(?:note|noted)(?: it| that)?)$/iu;
const RATHER_NOT =
  /^i(?:'d| would) rather not(?: say| talk about (?:it|that))?$|^i (?:can't|cannot) talk(?: just| right)? now$/iu;
const REMARK =
  /^(?:(?:that|this)(?:'s| is| was| sounds)|it(?:'s| is) (?:very |most )?(?=(?:kind|good|nice) of you)) ?(?:very |most |so |quite |a |an )*(?:kind|good|fair|generous|nice|lovely|thoughtful|polite)(?: (?:of you|to hear|offer|trade|deal|question|idea|thought))?$|^(?:a )?fair (?:trade|deal|offer|question|enough)$|^(?:what )?a (?:fine|good|lovely|merry) (?:tune|song|story)$|^only we two$|^any(?:one|body) near(?:by)?(?: us| either of us)?(?: can hear(?: us| this| it)?)?$/iu;
const WH = /^(?:and |but |so )?(?:what|who|which|where|when|why|how)\b/iu;
const YES_NO =
  /^(?:and |but |so )?(?:do|does|did|is|are|was|were|can|could|will|would|shall|should|may|have|has) /iu;
const ASKING = setOf("did was were has have had and but");
/** `Did you know the mill burned?` tells more than it asks. */
const TELLS =
  /\b(?:you|not|n't) (?:know|hear|heard|see|seen|notice|noticed|realise|realize|remember) (?!of\b|about\b|me\b|what\b|who\b|where\b|how\b|why\b|when\b|if\b|it$|that$|this$)/iu;

const ASSENT =
  /^(?:yes|yeah|aye|no|nope|nay|indeed|true|correct|right|exactly|certainly|very well|of course(?: not)?|all right|alright|ok|okay)(?=$|[ ,.!;…])/iu;
const ASKED_TO =
  /^(?:please |(?:can|could|will|would|may|shall) (?:you|i|we) (?:please |kindly )?)(\p{L}+)\b(.*)$/iu;
const ASKED_WHETHER =
  /^(?:would you like|do you want|are you (?:ready|willing|listening|there|well|all right)|may i|shall we)\b/iu;

/** Whether the input asks something of the character, so that a bare "Yes." says nothing more. */
function asksADeed(input: string): boolean {
  const asked = sentencesOf(plain(input))
    .at(-1)
    ?.replace(/[.!?]+$/u, "");
  if (asked === undefined) return false;
  if (ASKED_WHETHER.test(asked)) return !FINITE.test(asked.replace(/^(?:do|are) you\b/iu, ""));
  const told = ASKED_TO.exec(asked);
  return told !== null && DO.has(told[1]!.toLowerCase()) && !FINITE.test(told[2]!);
}

/** What of one sentence says nothing of the world: all of it, its opening, or nothing. */
export function conversational(sentence: string, context: TalkContext): string | undefined {
  const { input, names = [], own = [] } = context;
  const said = plain(sentence).replace(/^["“(]+|["”)]+$/gu, "");
  const asks = /\?$/u.test(said);
  let end = said.length;
  while (end > 0 && ".!?…".includes(said[end - 1]!)) end -= 1;
  const body = said.slice(0, end);
  let at = 0;
  let greeted = false;
  let polite = false;
  const skip = () => {
    while (at < body.length && " ,.!;…".includes(body[at]!)) at += 1;
  };
  const assent = ASSENT.exec(body);
  if (assent !== null) {
    if (!asksADeed(input)) {
      at = assent[0].length;
      skip();
      // Its yes answers a question about the world; what follows may still be talk.
      return at === body.length
        ? undefined
        : conversational(said[at]!.toUpperCase() + said.slice(at + 1), context);
    }
    at = assent[0].length;
    polite = true;
    skip();
  }
  for (;;) {
    const phrase = courtesy.exec(body.slice(at))?.[0];
    if (phrase === undefined) break;
    greeted ||= greeting.test(phrase);
    polite ||= !around.test(phrase);
    at += phrase.length;
    skip();
  }
  const rest = body.slice(at);
  if (rest === "") return polite ? sentence.trim() : undefined;
  const named = new Set(names.flatMap(wordsOf));
  const words = wordsOf(rest);
  if (
    greeted &&
    !asks &&
    words.length <= 3 &&
    /^\p{Lu}/u.test(rest) &&
    words.every((word) => named.has(word))
  )
    return sentence.trim();
  const asked = new Set(wordsOf(input));
  const spoken = (word: string, more?: ReadonlySet<string>) =>
    TALK.has(word) || asked.has(word) || more?.has(word) === true;
  if (asks) {
    const whether = YES_NO.test(rest);
    const talk =
      (whether || WH.test(rest)) &&
      !TELLS.test(rest) &&
      !/n't\b/iu.test(rest) &&
      !rest.split(/[,;:—–]/u).some((part, index) => index > 0 && FINITE.test(part)) &&
      words.every((word) => ASKING.has(word) || spoken(word, whether ? named : undefined));
    return talk || /^why not$/iu.test(rest) ? sentence.trim() : undefined;
  }
  const unknowing = UNKNOWING.exec(rest)?.[0];
  if (unknowing !== undefined) {
    const of = rest.slice(unknowing.length);
    return UNKNOWN_OF.test(of) && wordsOf(of).every((word) => spoken(word))
      ? sentence.trim()
      : `${said.slice(0, at)}${unknowing}.`;
  }
  const offer = OFFER.exec(rest);
  const holds = (more: string) =>
    !FINITE.test(more) && wordsOf(more).every((word) => spoken(word, named));
  const bid = BID.exec(rest)?.[1];
  const mine = new Set(own.flatMap(wordsOf));
  const introduced = /^(?:my name is|i am|i'm) (.+)$/iu.exec(rest);
  const talk =
    (offer !== null && DO.has(offer[1]!.toLowerCase()) && holds(offer[2] ?? "")) ||
    (bid !== undefined && holds(bid)) ||
    (introduced !== null && wordsOf(introduced[1]!).every((word) => mine.has(word))) ||
    [FEELING, NOTED, RATHER_NOT, REMARK].some((way) => way.test(rest)) ||
    (words.every((word) => ITSELF.has(word) || word === "backed") &&
      words.some((word) => ABOUT.has(word)));
  return talk ? sentence.trim() : undefined;
}

/** Who gave a character the lines its pack holds for it. */
const AUTHOR = "pack-author";

/**
 * The sources of a line its pack's author wrote for a character: what it says of the world, the
 * character was given to say, and that script is its record. Undefined when it says nothing of it.
 */
export function authoredSources(
  line: string,
  actorId: string,
  input: string,
): readonly ReplySource[] | undefined {
  const sources = sentencesOf(line)
    .filter((sentence) => conversational(sentence, { input }) !== sentence)
    .map(
      (claim): ReplySource => ({
        claim,
        words: "The one who wrote my part told me",
        how: { way: "told", tellerId: AUTHOR },
        record: { kind: "script", id: actorId, revision: 0 },
      }),
    );
  return sources.length === 0 ? undefined : sources;
}
