// How a topic is drawn on every screen: its main topic's colour slot (TOPIC_COLORS, assigned by the brain),
// a shade of it for sub-topics, and the icon picked at creation.
import { ICON_PATHS, Icon, type IconName } from './icons';
import { TOPIC_COLORS } from './shared/topic-style';

/** No topic, or a slot this UI doesn't know (an older brain, a hand-edited row): slate. */
export const OTHER = '--c-cat-other';
export const hueVar = (slot: unknown): string => ((TOPIC_COLORS as readonly unknown[]).includes(slot) ? `--c-topic-${String(slot)}` : OTHER);
export const isIcon = (v: unknown): v is IconName => typeof v === 'string' && Object.hasOwn(ICON_PATHS, v);

/**
 * How far a topic's colour moves from its main topic's toward the text ink (0 = the main topic itself): a step per
 * level, plus a slight per-topic offset so siblings differ. Toward the ink = lighter in dark mode, darker in light.
 */
export function variantAmount(slug: string): number {
  const depth = slug.split('/').length - 1;
  if (!depth) return 0;
  let h = 2166136261;
  for (const ch of slug) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return Math.min(0.5, depth * 0.15 + ((h >>> 0) % 3) * 0.06);
}

/** CSS colour of `hue` (a CSS variable) moved `shade` toward the text ink: color-mix in sRGB, like the canvas's mix. */
export const topicCss = (hue: string, shade: number): string =>
  shade ? `color-mix(in srgb, var(${hue}) ${Math.round((1 - shade) * 100)}%, var(--c-fg))` : `var(${hue})`;

/** A topic as the API describes it (agenda, veille): its slug, label, icon and main topic's slot. */
export interface TopicLook {
  slug: string;
  label: string;
  icon: string | null;
  color: string | null;
}
export const lookCss = (look: TopicLook | null | undefined, extraShade = 0): string =>
  look ? topicCss(hueVar(look.color), Math.min(0.6, variantAmount(look.slug) + extraShade)) : topicCss(OTHER, extraShade);

/** The topic's icon on a disc of its colour: the one mark used wherever a topic is named. */
export function TopicChip({ icon, color, size = 20, title }: { icon: string | null | undefined; color: string; size?: number; title?: string }) {
  return (
    <span title={title} className="inline-flex shrink-0 items-center justify-center rounded-full" style={{ background: color, width: size, height: size }}>
      <Icon name={isIcon(icon) ? icon : 'folder'} size={Math.round(size * 0.56)} className="text-bg" />
    </span>
  );
}
