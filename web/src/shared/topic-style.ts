// A topic's look: the icon an agent picks from this list at creation, and the colour slot the store
// assigns to each main topic (sub-topics wear variants of their root's colour, derived by the UI).
// Import-free on purpose: the web app carries a copy (web/src/shared/topic-style.ts, `npm run sync:web-shared`).

/** Icon names the UI can draw (lucide glyphs). */
export const TOPIC_ICONS = [
  'folder', 'folderGit', 'briefcase', 'house', 'users', 'baby', 'heartPulse', 'stethoscope', 'pawPrint',
  'wallet', 'trendingUp', 'receipt', 'landmark', 'chefHat', 'utensils', 'coffee', 'gamepad', 'dices', 'music',
  'film', 'book', 'camera', 'palette', 'plane', 'mapPin', 'car', 'bike', 'dumbbell', 'sprout', 'hammer',
  'wrench', 'server', 'code', 'bot', 'lightbulb', 'graduationCap', 'newspaper', 'bookmark', 'inbox',
  'clipboardCheck', 'calendar', 'shoppingCart', 'gift', 'shield', 'archive', 'sparkles', 'globe',
] as const;
export type TopicIcon = (typeof TOPIC_ICONS)[number];

/** Main-topic colour slots, in assignment order: consecutive slots sit far apart on the colour wheel. */
export const TOPIC_COLORS = [
  'cyan', 'orange', 'violet', 'green', 'pink', 'blue', 'amber', 'teal', 'fuchsia', 'lime', 'indigo', 'sky',
] as const;
export type TopicColor = (typeof TOPIC_COLORS)[number];

/** The slot a new main topic gets: the least used, ties broken by assignment order. */
export function nextColor(used: readonly string[]): TopicColor {
  const count = (c: string) => used.filter((u) => u === c).length;
  return TOPIC_COLORS.reduce((best, c) => (count(c) < count(best) ? c : best));
}
