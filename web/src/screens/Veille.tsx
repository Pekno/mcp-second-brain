import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  VEILLE_CATEGORIES,
  fetchVeille,
  mediaUrl,
  safeHttpUrl,
  useApi,
  type VeilleCard,
  type VeillePage,
  type VeilleCategory,
  type VeilleCounts,
} from '../api';
import { renderInline } from '../inline-md';
import { Stagger, Title } from '../motion-kit';

const CATEGORY: Record<VeilleCategory, { label: string; band: string }> = {
  'ai-agents': { label: 'IA & agents', band: 'bg-mint-300 text-forest-950' },
  'dev-tools': { label: 'Outils dev', band: 'bg-forest-900 text-mint-100' },
  'self-hosting': { label: 'Self-hosting', band: 'bg-mint-500 text-forest-950' },
  'web-design': { label: 'Web design', band: 'bg-peach-300 text-forest-950' },
  finance: { label: 'Finance', band: 'bg-peach-500 text-forest-950' },
  home: { label: 'Maison', band: 'bg-peach-100 text-forest-900' },
  other: { label: 'Autre', band: 'bg-mint-100 text-forest-900' },
};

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
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
};

function Picture({ card, className = '' }: { card: VeilleCard; className?: string }) {
  const [broken, setBroken] = useState(false);
  const cat = CATEGORY[card.category];
  if (!card.media || broken) {
    // No still (or it failed to load): a coloured band carrying the category.
    return (
      <div className={`flex flex-col items-center justify-center gap-3 ${cat.band} ${className}`} data-testid="fallback-band">
        <svg viewBox="0 0 24 24" className="h-10 w-10 opacity-70" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <rect x="3" y="5" width="18" height="14" rx="3" />
          <path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" />
        </svg>
        <span className="rounded-full bg-white/60 px-3 py-1 text-xs font-medium">{cat.label}</span>
      </div>
    );
  }
  return (
    <img
      src={mediaUrl(card.media.still)}
      alt=""
      loading="lazy"
      onError={() => setBroken(true)}
      className={`object-cover ${className}`}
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
      className={`glass-card group flex flex-col overflow-hidden text-left ${hidden ? 'invisible' : ''}`}
      aria-label={card.title}
    >
      <div className={`relative w-full overflow-hidden ${seen ? 'opacity-60' : ''}`} style={{ aspectRatio: '9 / 16' }}>
        <Picture card={card} className="h-full w-full" />
        {seen && <span className="absolute top-2 right-2 rounded-full bg-white/80 px-2 py-0.5 text-[11px] text-forest-700">vu</span>}
      </div>
      <div className="space-y-1 p-3">
        <h3 className="line-clamp-2 text-sm leading-snug font-semibold">{card.title}</h3>
        {card.description && <p className="line-clamp-2 text-xs text-forest-700">{renderInline(card.description)}</p>}
        <p className="text-xs text-forest-700/70">
          {[card.author && `@${card.author}`, fmtDate(card.saved)].filter(Boolean).join(' · ')}
        </p>
        {card.captionOnly && (
          <span className="inline-block rounded-full bg-peach-100 px-2 py-0.5 text-[11px] text-forest-900">résumé tiré de la légende</span>
        )}
      </div>
    </motion.button>
  );
}

function Bullets({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h3 className="mt-5 mb-2 font-serif text-xl italic text-forest-700">{title}</h3>
      <ul className="list-disc space-y-1.5 pl-5 text-sm">
        {items.map((b, i) => (
          <li key={i}>{renderInline(b)}</li>
        ))}
      </ul>
    </section>
  );
}

function Detail({ card, layoutId, onClose }: { card: VeilleCard; layoutId?: string; onClose: () => void }) {
  const url = card.source ? safeHttpUrl(card.source) : null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <motion.div
      className="fixed inset-0 z-50 flex items-center justify-center bg-forest-950/50 p-4"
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
        className="glass-card grid max-h-[92vh] w-full max-w-5xl overflow-hidden bg-white md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-center bg-forest-950">
          {card.media ? (
            <video
              controls
              preload="metadata"
              playsInline
              src={mediaUrl(card.media.video)}
              className="max-h-[92vh] w-full"
              style={{ aspectRatio: '9 / 16' }}
            />
          ) : (
            <Picture card={card} className="h-full min-h-60 w-full" />
          )}
        </div>
        <div className="overflow-y-auto p-6">
          <div className="flex items-start justify-between gap-4">
            <h2 className="text-2xl leading-tight font-light">{card.title}</h2>
            <button type="button" onClick={onClose} aria-label="Fermer" className="rounded-full px-3 py-1 text-xl text-forest-700 hover:bg-forest-900/10">
              ×
            </button>
          </div>
          <p className="mt-1 text-xs text-forest-700/70">
            {[card.author && `@${card.author}`, fmtDate(card.saved)].filter(Boolean).join(' · ')}
          </p>
          {card.description && <p className="mt-4 font-medium">{renderInline(card.description)}</p>}
          {card.captionOnly && <p className="mt-2 text-xs text-forest-700">Résumé tiré de la légende (pas de parole détectée).</p>}
          <Bullets title="Idées & actions" items={card.ideas} />
          <Bullets title="À savoir" items={card.worthKnowing} />
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <span className={`rounded-full px-3 py-1 text-xs font-medium ${CATEGORY[card.category].band}`}>{CATEGORY[card.category].label}</span>
            {card.tags.map((t) => (
              <span key={t} className="rounded-full bg-forest-900/10 px-2.5 py-0.5 text-xs">#{t}</span>
            ))}
          </div>
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer" className="mt-5 inline-block text-sm text-forest-700 underline">
              Ouvrir le reel
            </a>
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}

/** A filtered page can come back empty with more to read (the server's read budget ran out): keep paging until cards appear or the end. */
async function pageWithCards(cursor: string | null, category: string | null, live: () => boolean = () => true): Promise<VeillePage> {
  let page = await fetchVeille(cursor, category);
  // Capped, and abandoned once the caller is superseded (category switch / unmount).
  for (let i = 0; i < 10 && live() && page.cards.length === 0 && page.nextCursor; i++) page = await fetchVeille(page.nextCursor, category);
  return page;
}

export function VeilleScreen() {
  const reduce = useReducedMotion();
  const { data: counts } = useApi<VeilleCounts>('/ui/api/veille/counts');
  const [category, setCategory] = useState<VeilleCategory | null>(null);
  const [cards, setCards] = useState<VeilleCard[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [seen, setSeen] = useState(loadSeen);
  const opened = useRef(false);
  const epoch = useRef(0); // bumps on every category change/unmount: older requests are abandoned

  // A new filter restarts the list; a response for a stale filter is dropped.
  useEffect(() => {
    let live = true;
    epoch.current++;
    setLoading(true);
    setError(null);
    pageWithCards(null, category, () => live).then(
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
  }, [category]);

  const more = useCallback(() => {
    if (!cursor || loading) return;
    setLoading(true);
    const mine = epoch.current;
    const live = () => epoch.current === mine;
    pageWithCards(cursor, category, live).then(
      (p) => {
        if (!live()) return;
        setCards((c) => [...c, ...p.cards]);
        setCursor(p.nextCursor);
        setLoading(false);
      },
      (e: Error) => live() && (setError(e.message), setLoading(false)),
    );
  }, [cursor, loading, category]);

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
  const id = (c: VeilleCard) => (reduce ? undefined : `reel-${c.path}`);
  const close = useCallback(() => setSelected(null), []);
  const cats = VEILLE_CATEGORIES.filter((c) => !counts || (counts.categories[c] ?? 0) > 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <Title text="Votre" accent="veille" />
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filtrer par catégorie">
          {[null, ...cats].map((c) => (
            <button
              key={c ?? 'all'}
              type="button"
              aria-pressed={category === c}
              onClick={() => setCategory(c)}
              className={`rounded-full px-3.5 py-1.5 text-sm transition-colors ${
                category === c ? 'bg-forest-900 text-mint-100' : 'bg-white/70 text-forest-900 hover:bg-white'
              }`}
            >
              {c ? CATEGORY[c].label : 'Tout'}
            </button>
          ))}
        </div>
      </div>
      {error && <p role="alert">Veille indisponible ({error}).</p>}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_14rem]">
        <div>
          {!loading && !error && !cursor && cards.length === 0 && <p className="glass-card p-6">Aucun reel à afficher.</p>}
          <Stagger className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-4">
            {cards.map((c) => (
              <Tile key={c.path} card={c} seen={seen.has(c.path)} hidden={selected === c.path} layoutId={selected === c.path ? undefined : id(c)} onOpen={() => open(c)} />
            ))}
          </Stagger>
          {loading && <p className="mt-4 text-forest-700">Chargement…</p>}
          {cursor && !loading && (
            <button type="button" onClick={more} className="mx-auto mt-6 block rounded-full bg-forest-900 px-6 py-2.5 text-sm text-mint-100">
              Charger la suite
            </button>
          )}
        </div>
        <aside className="glass-card h-fit p-5" aria-label="Catégories">
          <h2 className="mb-3 font-serif text-xl italic text-forest-700">Catégories</h2>
          <ul className="space-y-1.5 text-sm">
            <li className="flex justify-between"><span>Tout</span><span className="tabular-nums">{counts?.total ?? '…'}</span></li>
            {VEILLE_CATEGORIES.map((c) => (
              <li key={c} className="flex justify-between">
                <button type="button" onClick={() => setCategory(c)} className={category === c ? 'font-semibold' : 'hover:underline'}>
                  {CATEGORY[c].label}
                </button>
                <span className="tabular-nums">{counts?.categories[c] ?? '…'}</span>
              </li>
            ))}
          </ul>
        </aside>
      </div>
      <AnimatePresence>{current && <Detail key={current.path} card={current} layoutId={id(current)} onClose={close} />}</AnimatePresence>
    </div>
  );
}
