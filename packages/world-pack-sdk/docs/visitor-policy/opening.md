# Opening

- Optional `opening` is a premise of one or two sentences, at most 512 characters (the scene
  protocol's limit on spoken text). Each player sees it verbatim before their first look in a town or private world and can reread it with `play_recap`.
- Optional `title` and `description` introduce the world publicly in MCP server information before anyone joins. Give the world a name and describe what to do in one or two sentences. Each field has the same length limit as `opening`.
- Without these fields the server uses the name and `about` of the game that starts with the world, or the sole game. Without a game description it uses `opening`. Keep all this text free of solutions. Hints and ending conditions stay out of the introduction.
