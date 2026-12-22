import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ActionError,
  VEILLE_CATEGORIES,
  action,
  fetchVeille,
  fetchVeilleTrash,
  mediaUrl,
  safeHttpUrl,
  useApi,
  type VeilleCard,
  type VeillePage,
  type VeilleCategory,
  type VeilleCounts,
} from '../api';
import { Icon } from '../icons';
import { renderInline } from '../inline-md';
import { Loading } from '../Loading';
import { Stagger, Title } from '../motion-kit';
import { Confirm } from '../runner-kit';
import { TopicChip, lookCss } from '../topic';
import { LOCALE, t } from '../i18n';

// Each category wears the colour of the topic it is about (the brain's counts say which); the four that are all
// about Projects are told apart as stepped shades of its colour.
const CATEGORY: Record<VeilleCategory, { label: string; shade: number }> = {
  'ai-agents': { label: t('IA & agents', 'AI & agents'), shade: 0 },
  'dev-tools': { label: t('Outils dev', 'Dev tools'), shade: 0.14 },
  'self-hosting': { label: 'Self-hosting', shade: 0.28 },
  'web-design': { label: t('Web design', 'Web design'), shade: 0.42 },
  finance: { label: 'Finance', shade: 0 },
  home: { label: t('Maison', 'Home'), shade: 0 },
  other: { label: t('Autre', 'Other'), shade: 0 },
};
const CategoryTopics = createContext<VeilleCounts['topics']>(undefined);
const categoryColor = (topics: VeilleCounts['topics'], c: VeilleCategory) => lookCss(topics?.[c], CATEGORY[c].shade);
function useTint() {
  const topics = useContext(CategoryTopics);
  return (c: VeilleCategory) => ({ '--c': categoryColor(topics, c) }) as CSSProperties;
}

/** Where a card comes from, read off its source URL; anything else is a reel. The keys are the brain's `origin` filter values. */
const ORIGINS = [
  { key: 'github', label: 'GitHub', icon: 'github', host: /(^|\.)github\.com$/, open: t('Ouvrir sur GitHub', 'Open on GitHub') },
  { key: 'youtube', label: 'YouTube', icon: 'youtube', host: /(^|\.)youtube\.com$/, open: t('Ouvrir sur YouTube', 'Open on YouTube') },
  { key: 'instagram', label: 'Instagram', icon: 'instagram', host: /^/, open: t('Ouvrir le reel', 'Open the reel') },
] as const;
type Origin = (typeof ORIGINS)[number]['key'];
function origin(card: VeilleCard) {
  const url = card.source ? new URL(safeHttpUrl(card.source) ?? 'about:blank') : null;
  const found = ORIGINS.find((o) => o.host.test(url?.hostname ?? ''))!; // the last one takes any host
  const id = (found.key === 'youtube' && url?.searchParams.get('v')) || '';
  // youtubeId: the video of a watch URL, when it can be played in place
  return { key: found.key, open: found.open, repo: found.key === 'github', youtubeId: /^[\w-]{11}$/.test(id) ? id : null };
}

/** The one outside address the app frames (`frame-src` in the web server's CSP): YouTube's no-cookie player. */
const YOUTUBE_EMBED = 'https://www.youtube-nocookie.com/embed/';

const SEEN_KEY = 'veille-seen';
/** Read marks live in this browser only (no server write). */
export const loadSeen = (): Set<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
};
const saveSeen = (s: Set<string>) => {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...s]));
  } catch {
    /* storage unavailable: the mark just won't persist */
  }
};

const fmtDate = (d: string) => {
  const t = new Date(`${d}T00:00:00`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' });
};

function Picture({ card, className = '' }: { card: VeilleCard; className?: string }) {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const tint = useTint();
  const cat = CATEGORY[card.category];
  if (!card.media || broken) {
    // No still (or it failed to load): a coloured band carrying the category.
    return (
      <div className={`cat-band flex flex-col items-center justify-center gap-3 ${className}`} style={tint(card.category)} data-testid="fallback-band">
        {origin(card).repo ? (
          <Icon name="folderGit" size={40} className="opacity-70" />
        ) : (
          <svg viewBox="0 0 24 24" className="h-10 w-10 opacity-70" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
            <rect x="3" y="5" width="18" height="14" rx="3" />
            <path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" />
          </svg>
        )}
        <span className="rounded-full bg-surface/90 px-3 py-1 text-xs font-medium">{cat.label}</span>
      </div>
    );
  }
  return (
    <div className={`relative overflow-hidden ${loaded ? '' : 'skeleton'} ${card.media.video ? '' : 'bg-black'} ${className}`}>
      {/* here, not in Tile: the fallback band already draws its own play mark */}
      <span aria-hidden className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none">
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm">
          <Icon name="play" size={20} />
        </span>
      </span>
      <img
        // a cached image can be complete before React attaches onLoad
        ref={(el) => {
          if (el && !loaded && el.complete && el.naturalWidth > 0) setLoaded(true);
        }}
        src={mediaUrl(card.media.still)}
        alt=""
        loading="lazy"
        onLoad={() => setLoaded(true)}
        onError={() => setBroken(true)}
        // a poster alone is a 16:9 thumbnail carrying its title: shown whole, never cropped to the 9:16 tile
        className={`h-full w-full ${card.media.video ? 'object-cover' : 'object-contain'} transition-[opacity,scale] duration-500 ease-out motion-reduce:transition-none motion-safe:group-hover:scale-105 motion-safe:group-focus-visible:scale-105 ${loaded ? 'opacity-100' : 'opacity-0'}`}
      />
    </div>
  );
}

/** A YouTube video played in place. Nothing is asked of YouTube until play is pressed: the poster is the vault's own. */
function YouTubePlayer({ card, id }: { card: VeilleCard; id: string }) {
  const [playing, setPlaying] = useState(false);
  if (!playing) {
    return (
      <button type="button" onClick={() => setPlaying(true)} aria-label={t('Lire la vidéo', 'Play the video')} className="relative block aspect-video w-full">
        <Picture card={card} className="h-full w-full" />
        {card.media && (
          <span aria-hidden className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
            <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm">
              <Icon name="play" size={28} />
            </span>
          </span>
        )}
      </button>
    );
  }
  return (
    <iframe
      src={`${YOUTUBE_EMBED}${id}?autoplay=1`}
      title={card.title}
      allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
      allowFullScreen
      // YouTube refuses to play without a referrer, and the app's own policy sends none to other sites: the origin alone goes out.
      referrerPolicy="strict-origin-when-cross-origin"
      className="aspect-video w-full"
    />
  );
}

function Tile({ card, seen, hidden, layoutId, onOpen }: {
  card: VeilleCard;
  seen: boolean;
  hidden: boolean;
  layoutId?: string;
  onOpen: () => void;
}) {
  return (
    <motion.button
      type="button"
      layoutId={layoutId}
      onClick={onOpen}
      className={`glass-card group tile-pop flex flex-col overflow-hidden text-left ${hidden ? 'invisible' : ''}`}
      aria-label={card.title}
    >
      <div className={`relative w-full overflow-hidden ${seen ? 'opacity-60' : ''}`} style={{ aspectRatio: '9 / 16' }}>
        <Picture card={card} className="h-full w-full" />
        {seen && (
          <span className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-full bg-surface/90 px-2 py-0.5 text-[11px] text-muted">
            <Icon name="check" size={11} />
            <span>{t('vu', 'seen')}</span>
          </span>
        )}
      </div>
      <div className="space-y-1 p-3">
        <h3 className="line-clamp-2 text-sm leading-snug font-semibold">{card.title}</h3>
        {card.description && <p className="line-clamp-2 text-xs text-muted">{renderInline(card.description)}</p>}
        <p className="text-xs text-muted">
          {[card.author && `@${card.author}`, fmtDate(card.saved)].filter(Boolean).join(' · ')}
        </p>
        {card.captionOnly && (
          <span className="inline-block rounded-full bg-warn/15 px-2 py-0.5 text-[11px] text-warn">{t('résumé tiré de la légende', 'summary taken from the caption')}</span>
        )}
      </div>
    </motion.button>
  );
}

function Bullets({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h3 className="mt-5 mb-2 font-serif text-xl italic text-muted">{title}</h3>
      <ul className="list-disc space-y-1.5 pl-5 text-sm">
        {items.map((b, i) => (
          <li key={i}>{renderInline(b)}</li>
        ))}
      </ul>
    </section>
  );
}

/** `actions` are the card's buttons, on the row of its source link; `notice` is what the last one answered, above that row. */
function Detail({ card, layoutId, onClose, actions, notice, locked }: { card: VeilleCard; layoutId?: string; onClose: () => void; actions?: ReactNode; notice?: ReactNode; locked?: boolean }) {
  const url = card.source ? safeHttpUrl(card.source) : null;
  const { youtubeId, open } = origin(card);
  const tint = useTint();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !locked && onClose(); // a Confirm on top takes the Escape
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, locked]);
  return (
    <motion.div
      className="fixed inset-0 z-50 m-0 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" // m-0: the parent's space-y margin would shorten it when a Confirm follows
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
    >
      <motion.div
        layoutId={layoutId}
        role="dialog"
        aria-modal="true"
        aria-label={card.title}
        // The row is capped at the box (minmax(0,1fr)), else it grows to the text and the text column never scrolls;
        // stacked on a phone, the video fills the screen, so the whole dialog scrolls there instead.
        // A YouTube video is 16:9: its player sits on top at every width, the text under it.
        className={`glass-card grid max-h-[92vh] w-full overflow-y-auto ${youtubeId ? 'max-w-3xl' : 'max-w-5xl md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-center bg-black">
          {card.media?.video ? (
            <video
              controls
              preload="metadata"
              playsInline
              src={mediaUrl(card.media.video)}
              className="max-h-[92vh] w-full"
              style={{ aspectRatio: '9 / 16' }}
            />
          ) : youtubeId ? (
            <YouTubePlayer card={card} id={youtubeId} />
          ) : (
            <Picture card={card} className="h-full min-h-60 w-full" />
          )}
        </div>
        <div className="overflow-y-auto p-6">
          <div className="flex items-start justify-between gap-4">
            <h2 className="text-2xl leading-tight font-light">{card.title}</h2>
            <button type="button" onClick={onClose} aria-label={t('Fermer', 'Close')} className="btn flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted hover:bg-surface-2 hover:text-fg">
              <Icon name="x" size={18} />
            </button>
          </div>
          <p className="mt-1 text-xs text-muted">
            {[card.author && `@${card.author}`, fmtDate(card.saved)].filter(Boolean).join(' · ')}
          </p>
          {card.description && <p className="mt-4 font-medium">{renderInline(card.description)}</p>}
          {card.captionOnly && <p className="mt-2 text-xs text-muted">{t('Résumé tiré de la légende (pas de parole détectée).', 'Summary taken from the caption (no speech detected).')}</p>}
          <Bullets title={t('Idées & actions', 'Ideas & actions')} items={card.ideas} />
          <Bullets title={t('À savoir', 'Good to know')} items={card.worthKnowing} />
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <span style={tint(card.category)} className="cat-pill rounded-full px-3 py-1 text-xs font-medium">{CATEGORY[card.category].label}</span>
            {card.tags.map((t) => (
              <span key={t} className="rounded-full bg-surface-2 px-2.5 py-0.5 text-xs">#{t}</span>
            ))}
          </div>
          {(url || actions) && (
            <div className="mt-6 border-t border-border pt-4">
              {notice}
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                {url ? (
                  <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm text-muted underline transition-colors hover:text-accent">
                    {open}
                    <Icon name="arrowUpRight" size={14} />
                  </a>
                ) : (
                  <span />
                )}
                {actions}
              </div>
            </div>
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}

/** A filtered page can come back empty with more to read (the server's read budget ran out): keep paging until cards appear or the end. */
async function pageWithCards(cursor: string | null, category: string | null, from: Origin | null, live: () => boolean = () => true): Promise<VeillePage> {
  let page = await fetchVeille(cursor, category, from);
  // Capped, and abandoned once the caller is superseded (filter switch / unmount).
  for (let i = 0; i < 10 && live() && page.cards.length === 0 && page.nextCursor; i++) page = await fetchVeille(page.nextCursor, category, from);
  return page;
}

const GRID = 'grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5 2xl:grid-cols-6';

/** `canTrash`: an unscoped session. `canReingest`: one that also has the runner, which does a note again from its source. */
export function VeilleScreen({ canTrash = false, canReingest = false }: { canTrash?: boolean; canReingest?: boolean }) {
  const reduce = useReducedMotion();
  const { data: loadedCounts } = useApi<VeilleCounts>('/ui/api/veille/counts');
  const [counts, setCounts] = useState<VeilleCounts | null>(null);
  useEffect(() => setCounts(loadedCounts), [loadedCounts]);
  const [trashView, setTrashView] = useState(false);
  const [confirming, setConfirming] = useState<'trash' | 'reingest' | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [started, setStarted] = useState(false); // a re-import was accepted for the open card
  const [category, setCategory] = useState<VeilleCategory | null>(null);
  const [from, setFrom] = useState<Origin | null>(null); // the source filter
  const [cards, setCards] = useState<VeilleCard[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [seen, setSeen] = useState(loadSeen);
  const opened = useRef(false);
  const epoch = useRef(0); // bumps on every filter change/unmount: older requests are abandoned

  // A new filter restarts the list; a response for a stale filter is dropped.
  useEffect(() => {
    let live = true;
    epoch.current++;
    setLoading(true);
    setError(null);
    (trashView ? fetchVeilleTrash() : pageWithCards(null, category, from, () => live)).then(
      (p) => {
        if (!live) return;
        setCards(p.cards);
        setCursor(p.nextCursor);
        setLoading(false);
      },
      (e: Error) => live && (setError(e.message), setLoading(false)),
    );
    return () => {
      live = false;
      epoch.current++;
    };
  }, [category, from, trashView]);

  const more = useCallback(() => {
    if (!cursor || loading) return;
    setLoading(true);
    const mine = epoch.current;
    const live = () => epoch.current === mine;
    pageWithCards(cursor, category, from, live).then(
      (p) => {
        if (!live()) return;
        setCards((c) => [...c, ...p.cards]);
        setCursor(p.nextCursor);
        setLoading(false);
      },
      (e: Error) => live() && (setError(e.message), setLoading(false)),
    );
  }, [cursor, loading, category, from]);

  const open = (card: VeilleCard) => {
    setSelected(card.path);
    setSeen((s) => {
      const next = new Set(s).add(card.path);
      saveSeen(next);
      return next;
    });
  };

  // Dev-only (stripped from the production build): ?open=1 opens the first card, for screenshots.
  useEffect(() => {
    if (import.meta.env.DEV && !opened.current && cards[0] && new URLSearchParams(location.search).has('open')) {
      opened.current = true;
      open(cards[0]);
    }
  }, [cards]);

  const current = cards.find((c) => c.path === selected);
  /** Move the open reel to / out of the trash, then drop it from this list and fix the counts. */
  const move = async (card: VeilleCard, kind: 'trash' | 'restore') => {
    setBusy(true);
    setActionError(null);
    try {
      await action(`/ui/api/veille/${kind}`, { path: card.path, confirm: true });
      setCards((cs) => cs.filter((c) => c.path !== card.path));
      setSelected(null);
      setConfirming(null);
      const d = kind === 'trash' ? -1 : 1;
      const o = origin(card).key;
      setCounts((c) => c && {
        ...c,
        total: c.total + d,
        categories: { ...c.categories, [card.category]: (c.categories[card.category] ?? 0) + d },
        origins: c.origins && { ...c.origins, [o]: (c.origins[o] ?? 0) + d },
      });
    } catch (e) {
      setConfirming(null);
      setActionError(e instanceof ActionError || e instanceof Error ? e.message : t('Échec', 'Failed'));
    } finally {
      setBusy(false);
    }
  };
  /** Ask the runner to do the open card's note again from its source. It answers at once; the work takes minutes. */
  const reingest = async (card: VeilleCard) => {
    setBusy(true);
    setActionError(null);
    setConfirming(null);
    try {
      await action('/ui/runner/veille/reingest', { path: card.path });
      setStarted(true);
    } catch (e) {
      setActionError(e instanceof ActionError || e instanceof Error ? e.message : t('Échec', 'Failed'));
    } finally {
      setBusy(false);
    }
  };
  const id = (c: VeilleCard) => (reduce ? undefined : `reel-${c.path}`);
  const close = useCallback(() => {
    setSelected(null);
    setConfirming(null);
    setActionError(null);
    setStarted(false);
  }, []);
  const chipLabel = (c: VeilleCategory | null) => {
    const n = c ? counts?.categories[c] : counts?.total;
    return `${c ? CATEGORY[c].label : t('Tout', 'All')}${n === undefined ? '' : ` · ${n}`}`;
  };
  const sentinel = useRef<HTMLDivElement>(null);
  const hasIO = typeof IntersectionObserver !== 'undefined';
  // Infinite scroll: `more` re-guards on loading/cursor and on the epoch, so a stale page never appends.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasIO) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && more(), { rootMargin: '600px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, hasIO, cursor]);
  const cats = VEILLE_CATEGORIES.filter((c) => !counts || (counts.categories[c] ?? 0) > 0);
  // The chosen one stays even at zero (its last card was just trashed): it is the way to lift the filter.
  const origins = ORIGINS.filter((o) => !counts?.origins || (counts.origins[o.key] ?? 0) > 0 || from === o.key);
  const chip = (on: boolean) =>
    `btn inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-sm ${on ? 'border-accent bg-accent text-accent-fg' : 'border-border bg-surface text-fg hover:border-accent'}`;

  return (
    <CategoryTopics.Provider value={counts?.topics}>
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <Title text={trashView ? t('La', 'The') : t('Votre', 'Your')} accent={trashView ? t('corbeille', 'trash') : t('veille', 'feed')} />
        <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('Filtrer par catégorie', 'Filter by category')}>
          {canTrash && (
            <button
              type="button"
              aria-pressed={trashView}
              onClick={() => (setCategory(null), setFrom(null), setSelected(null), setTrashView((t) => !t))}
              className={chip(trashView)}
            >
              <Icon name="trash" size={14} />
              {t('Corbeille', 'Trash')}
            </button>
          )}
          {(trashView ? [] : [null, ...cats]).map((c) => (
            <button
              key={c ?? 'all'}
              type="button"
              aria-pressed={category === c}
              onClick={() => setCategory(c)}
              className={chip(category === c)}
            >
              {c && <TopicChip icon={counts?.topics?.[c]?.icon} color={categoryColor(counts?.topics, c)} size={18} />}
              {chipLabel(c)}
            </button>
          ))}
        </div>
        {/* One source alone is nothing to choose from. Pressing the chosen one again lifts the filter.
            shortcut: each chip counts the whole veille, not what the other filter leaves; have the brain count per pair if empty combinations get in the way. */}
        {!trashView && (origins.length > 1 || from) && (
          <div className="flex flex-wrap gap-2" role="group" aria-label={t('Filtrer par source', 'Filter by source')}>
            {origins.map((o) => (
              <button key={o.key} type="button" aria-pressed={from === o.key} onClick={() => setFrom(from === o.key ? null : o.key)} className={chip(from === o.key)}>
                <Icon name={o.icon} size={14} />
                {o.label}
                {counts?.origins && ` · ${counts.origins[o.key] ?? 0}`}
              </button>
            ))}
          </div>
        )}
        </div>
      </div>
      {error && (
        <p role="alert" className="flex items-center gap-2">
          <Icon name="alert" size={16} className="text-warn" />
          {t(`Veille indisponible (${error}).`, `Feed unavailable (${error}).`)}
        </p>
      )}
      {!loading && !error && !cursor && cards.length === 0 && (
        <p className="glass-card flex flex-col items-center gap-3 p-10 text-center text-muted">
          <Icon name={trashView ? 'trash' : 'inbox'} size={28} className="opacity-70" />
          {trashView ? t('La corbeille est vide.', 'The trash is empty.') : t('Rien à afficher.', 'Nothing to show.')}
        </p>
      )}
      {loading && cards.length === 0 && (
        <div className={GRID} aria-hidden>
          {Array.from({ length: 10 }, (_, i) => (
            <div key={i} className="glass-card skeleton overflow-hidden" style={{ aspectRatio: '9 / 16' }} />
          ))}
        </div>
      )}
      <Stagger className={GRID}>
        {cards.map((c) => (
          <Tile key={c.path} card={c} seen={seen.has(c.path)} hidden={selected === c.path} layoutId={selected === c.path ? undefined : id(c)} onOpen={() => open(c)} />
        ))}
      </Stagger>
      {loading && <Loading className={cards.length > 0 ? 'justify-center' : ''} />}
      {cursor && <div ref={sentinel} aria-hidden className="h-px" />}
      {cursor && !loading && !hasIO && (
        <button type="button" onClick={more} className="btn mx-auto block rounded-full border border-border px-4 py-1.5 text-xs text-muted hover:border-accent hover:text-accent">
          {t('Charger la suite', 'Load more')}
        </button>
      )}
      <AnimatePresence>
        {current && (
          <Detail
            key={current.path}
            card={current}
            layoutId={id(current)}
            onClose={close}
            locked={confirming !== null}
            notice={
              <>
                {actionError && <p role="alert" className="mb-2 text-sm text-danger">{actionError}</p>}
                {started && <p role="status" className="mb-2 text-sm text-muted">{t('Réimport lancé : la note sera à jour dans quelques minutes. Le suivi est dans Jobs.', 'Re-import started: the note will be up to date in a few minutes. Progress is in Jobs.')}</p>}
              </>
            }
            actions={
              (canTrash || canReingest) && (
                <div className="flex flex-wrap items-center gap-2">
                  {trashView ? (
                    canTrash && (
                      <button type="button" disabled={busy} onClick={() => void move(current, 'restore')} className="btn inline-flex items-center gap-2 rounded-full border border-border px-4 py-1.5 text-sm hover:border-accent hover:text-accent">
                        {busy ? <Icon name="loader" size={14} className="animate-spin motion-reduce:animate-none" /> : <Icon name="restore" size={14} />}
                        {t('Restaurer', 'Restore')}
                      </button>
                    )
                  ) : (
                    <>
                      {canReingest && (
                        <button type="button" disabled={busy || started} onClick={() => setConfirming('reingest')} className="btn inline-flex items-center gap-2 rounded-full border border-border px-4 py-1.5 text-sm hover:border-accent hover:text-accent">
                          <Icon name="refresh" size={14} />
                          {t('Réimporter', 'Re-import')}
                        </button>
                      )}
                      {canTrash && (
                        <button type="button" disabled={busy} onClick={() => setConfirming('trash')} className="btn inline-flex items-center gap-2 rounded-full border border-border px-4 py-1.5 text-sm text-danger hover:border-danger">
                          <Icon name="trash" size={14} />
                          {t('Mettre à la corbeille', 'Move to trash')}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )
            }
          />
        )}
      </AnimatePresence>
      {confirming === 'trash' && current && (
        <Confirm title={t('Mettre cette note à la corbeille ?', 'Move this note to the trash?')} confirmLabel={t('Mettre à la corbeille', 'Move to trash')} onCancel={() => setConfirming(null)} onConfirm={() => void move(current, 'trash')}>
          <p className="text-sm text-muted">
            {t('La note passe dans la corbeille. Sa vidéo et son image sont conservées et elle ne sera pas réimportée. Vous pourrez la restaurer depuis l’onglet Corbeille.', 'The note moves to the trash. Its video and image are kept and it will not be re-imported. You can restore it from the Trash tab.')}
          </p>
        </Confirm>
      )}
      {confirming === 'reingest' && current && (
        <Confirm title={t('Réimporter cette note ?', 'Re-import this note?')} confirmLabel={t('Réimporter', 'Re-import')} onCancel={() => setConfirming(null)} onConfirm={() => void reingest(current)}>
          <p className="text-sm text-muted">
            {t('Le contenu est relu à sa source, puis le résumé, la transcription et les tags de la note sont réécrits. Ce que vous avez modifié à la main dans la note est perdu.', 'The content is read again from its source, then the note’s summary, transcript and tags are rewritten. Anything you edited by hand in the note is lost.')}
          </p>
        </Confirm>
      )}
    </div>
    </CategoryTopics.Provider>
  );
}
