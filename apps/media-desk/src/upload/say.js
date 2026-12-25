// The upload page's words, kept apart from the page so each one can be read and checked on its own.
// Every sentence is plain: what happens to the file, who sees it, and how its check went.

/** The ticket's own claims, read from the link; the desk verifies it when the file arrives. */
export function readTicket(fragment) {
  const parts = typeof fragment === "string" ? fragment.split(".") : [];
  if (parts.length !== 3) return undefined;
  try {
    const json = atob(parts[1].replaceAll("-", "+").replaceAll("_", "/"));
    const claims = JSON.parse(json);
    if (claims.kind !== "photo" && claims.kind !== "sound") return undefined;
    if (claims.keep !== "file" && claims.keep !== "words") return undefined;
    if (!Number.isInteger(claims.exp)) return undefined;
    return { kind: claims.kind, keep: claims.keep, exp: claims.exp };
  } catch {
    return undefined;
  }
}

const NOUN = { photo: "photo", sound: "recording" };

/** What the page says about where the file goes and who will see it. */
export function describe({ kind, keep }) {
  const noun = NOUN[kind];
  const words = kind === "photo" ? "a short description of it" : "down what is said in it";
  const checks =
    kind === "photo"
      ? "To check it, the desk sends it to Amazon Rekognition (AWS), which looks for nudity, bank cards, identity documents, children and readable text, and to Anthropic, which describes it in a few plain sentences."
      : "To check it, the desk sends it to OpenAI, which writes down what is said.";
  return {
    title: `Leave a ${noun} in this world`,
    where:
      keep === "file"
        ? `Your ${noun} goes only to this world's media desk, which the world's owner runs. The desk checks it, makes a clean copy without hidden details such as where or when it was made, and keeps that copy in the owner's own storage.`
        : `Your ${noun} goes only to this world's media desk, which the world's owner runs. The desk checks it, writes ${words}, and then deletes the file. Only those words stay.`,
    checks: `${checks} The words are then read for personal details through Vercel AI Gateway.`,
    who:
      keep === "file"
        ? `You and the world's owner can see your ${noun}. Nobody else can open it unless you bring it into the world. Then whoever finds it can open it while signed in to the world.`
        : `You and the world's owner can read its words. Nobody else in this world can.`,
    choose: kind === "photo" ? "Choose a photo" : "Choose a recording",
    make: kind === "photo" ? "Take a photo now" : "Record now",
    accept: kind === "photo" ? "image/*" : "audio/*",
  };
}

/** The desk's answer to the upload, as one of the page's states. */
export function answerState(answer) {
  if (answer?.status === "passed") return { state: "passed" };
  if (answer?.error === "media-refused" && answer.category === "ticket") return { state: "used" };
  if (answer?.error === "media-refused" && typeof answer.reason === "string")
    return { state: "refused", reason: answer.reason };
  return { state: "failed" };
}

/** One state of the page, in plain words. */
export function say({ state, kind, reason }) {
  const noun = NOUN[kind] ?? "file";
  switch (state) {
    case "incomplete":
      return "This link is not complete. Ask your app for a new link.";
    case "expired":
      return "This link has run out, so nothing can be sent with it. Ask your app for a new link.";
    case "chosen":
      return `Your ${noun} is ready to send.`;
    case "none":
      return `Choose a ${noun} first, or make one now.`;
    case "checking":
      return `Sent. Your ${noun} is being checked. This can take up to a minute, so keep this page open.`;
    case "passed":
      return `Passed. Your ${noun} is ready. Go back to your app and bring it into the world.`;
    case "refused":
      return `Refused. ${reason}`;
    case "used":
      return "This link has already been used or has run out, so nothing was kept. Ask your app for a new link.";
    default:
      return `The desk didn't answer. Ask your app whether your ${noun} is ready, and if it isn't, ask for a new link.`;
  }
}
