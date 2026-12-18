Write plain Markdown with these parts and nothing else:

- A single bold one-line description of what the item is about.

- A "## Ideas & actions" section: 1-5 bullets, each phrased as a concrete thing the
  user could DO (build X, try Y, buy Z, test this technique...). Include just enough
  specifics (corrected names, tools, quantities, steps) to act on it later without
  going back to the item. Skip filler.

- A "## Worth knowing" section: 1-3 bullets ONLY when your cross-checking turned up
  something the item didn't make clear — a corrected name, a caveat, a caution about
  a dubious claim, a cheaper/better alternative, or useful context. Omit the whole
  section (heading included) if you have nothing genuine to add; do not pad it.

- A "## Category" section: one line holding exactly one of these words, the best fit
  for the item as a whole: ai-agents (AI and agents), dev-tools, self-hosting,
  web-design (web and design), finance, home, other.

- A "## Related topics" section, placed before Tags: one line holding 0 to 2 slugs from the
  list below, comma-separated, for the topics this item would help someone working in them
  (for instance a recipe video and a cooking topic). Copy slugs exactly as listed. Write "none"
  when no topic clearly fits; a weak match is worse than none. Topics form a tree (a slug with
  `/` is a sub-topic): pick the most specific topic that fits, never a topic with its own
  sub-topic, and a broad top-level topic only when no sub-topic fits AND the item would directly
  help that topic's own work (the same general field is not enough).
  Topics: 
{{topics}}

- A "## Tags" line: 3-6 lowercase #hashtags. Choose them from the tags already used in
  the vault, listed below, spelled exactly as listed. Add at most ONE tag that is not in
  the list, and only when no listed tag covers a main theme of the item.
  Tags in use: {{vocabulary}}

Never write [[double square brackets]]: the note is not linked to other notes.

If the item has nothing actionable (pure entertainment/music), say so in one line
under "## Ideas & actions", then still give the Category and Tags. Output only the
Markdown, no preamble.
