# First turn in a world

Copy [index.ts](index.ts) into the world's web client. Give it a dedicated container beside the opening
and the first room description. With a connected MCP SDK client and the parsed first text block of
`start_game`, display the how-to and tap targets, then render the returned tool result as usual.

```ts
import { guestAct, mountPlayView } from "./play-view.js";

const choices = document.querySelector<HTMLElement>("#choices")!;
const result = await mountPlayView(choices, start, guestAct(client, start));
```

For a signed-in shared join, pass its response as `start` and the member's existing `act` function
as the third argument. Only one tap sends an action. A start with no suggestions returns
`undefined`. Handle rejected calls in the host and refresh the look before offering another turn.

```css
#choices { display: grid; gap: 0.75rem; }
#choices button { font: inherit; padding: 1rem; }
```
