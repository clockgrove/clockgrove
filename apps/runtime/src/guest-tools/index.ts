// Each line registers one guest tool; their order here is the order tools/list shows them in.
import "./start-game.js";
import "./join-game.js";
import "./invite.js";
import "./leave.js";
import "./wait-for-perceptions.js";
import "./look.js";
import "./act.js";
import "./why.js";
import "./recap.js";
import "./hint.js";
import "./gazette.js";
import "./shared-join.js";
import "./shared-look.js";
import "./shared-go.js";
import "./shared-attempt.js";
import "./shared-emote.js";
import "./shared-say.js";
import "./shared-whisper.js";
import "./shared-wait.js";
import "./shared-retry.js";
import "./shared-open.js";
import "./shared-commons.js";
import "./shared-plot.js";
import "./shared-media.js";
import "./shared-media-page.js";
import "./shared-media-bring.js";

export { type GuestTool, type GuestToolContext, guestTools } from "./registry.js";
