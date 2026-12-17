/**
 * Canonical tag form. One helper, used on every write path so the convention can't be forgotten:
 * lowercase, ASCII (accents stripped), non-alphanumeric runs collapsed to a single '-', and '/'
 * kept as the sub-tag separator. A tag is therefore a '/'-path and a parent gathers its descendants
 * (see `tagMatches`): `lang` covers `lang/java` and `lang/typescript`. Idempotent.
 */
export function normalizeTag(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // drop combining accents: é -> e
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, '-') // any other run (space, punctuation, _) -> single dash
    .replace(/-*\/-*/g, '/') // tidy dashes hugging a slash: "a - / - b" -> "a/b"
    .replace(/\/{2,}/g, '/') // collapse repeated slashes
    .replace(/-{2,}/g, '-') // collapse repeated dashes
    .replace(/^[-/]+|[-/]+$/g, ''); // trim leading/trailing separators
}

/**
 * Does a topic's route tag match an existing tag name? True when they're equal OR the candidate is a
 * descendant (`routeTag/...`) — so a route filtering on `lang` pulls in every `lang/*`, mirroring
 * Obsidian's native nested-tag search. Both sides are normalized first.
 */
export function tagMatches(routeTag: string, candidate: string): boolean {
  const r = normalizeTag(routeTag);
  const c = normalizeTag(candidate);
  return r !== '' && (c === r || c.startsWith(r + '/'));
}
