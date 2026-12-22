import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useReducedMotion } from 'motion/react';
import { useApi, withScope, type AgendaView } from '../api';
import { COLORS, DEFAULT_FILTERS, GraphEngine, buildModel, firstMatch, hueCss, type Filters, type GraphJson, type Mode } from '../graph/engine';
import { Panel } from '../graph/Panel';
import { Icon } from '../icons';
import { Loading } from '../Loading';
import { Card, Stagger, Title } from '../motion-kit';
import { t } from '../i18n';

const MODES: Array<[Mode, string]> = [['neural', t('Réseau', 'Network')], ['constellation', 'Constellation'], ['lineage', t('Lignée', 'Lineage')]];

/** The legend's marks, drawn like the canvas draws them: lock badge, square sources, small tag dot. */
const Lock = () => (
  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full" style={{ background: COLORS.high }}>
    <Icon name="lock" size={10} className="text-bg" />
  </span>
);
const Square = ({ color }: { color: string }) => <span className="inline-block h-3 w-3 shrink-0 rounded-[3px] border-2 bg-surface" style={{ borderColor: color }} />;
const TagDot = () => <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: COLORS.tag }} />;
const FILTERS: Array<[keyof Filters, string, ReactNode]> = [
  ['high', t('Sensibilité haute', 'High sensitivity'), <Lock key="h" />],
  ['local', t('Locales', 'Local'), <Square key="l" color={COLORS.local} />],
  ['external', t('Externes', 'External'), <Square key="e" color={COLORS.external} />],
  ['tags', 'Tags', <TagDot key="t" />],
];

const roundBtn = 'btn flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface/90 text-muted hover:text-fg';

function GraphView({ graph, agenda, agendaError }: { graph: GraphJson; agenda: AgendaView | null; agendaError: string | null }) {
  const reduce = useReducedMotion();
  const model = useMemo(() => buildModel(graph), [graph]);
  const roots = useMemo(() => model.nodes.filter((n) => n.type === 'topic' && !n.sub).sort((a, b) => a.label.localeCompare(b.label)), [model]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const engine = useRef<GraphEngine | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('neural');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const root = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  // Native fullscreen only: the browser owns Esc, and the top layer escapes the cards' motion transforms.
  useEffect(() => {
    const sync = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen().catch(() => undefined);
  };

  useEffect(() => {
    if (!canvas.current || !wrap.current) return;
    const e = new GraphEngine(canvas.current, wrap.current, model, setSelected, reduce !== true);
    engine.current = e;
    e.start();
    // /graph#<node id> opens focused on that node (the Status tiles link here). The hash, not the query: withScope forwards the query to the brain.
    const pick = location.hash.slice(1);
    if (pick && Object.hasOwn(model.byId, pick)) setSelected(pick);
    return () => {
      e.stop();
      engine.current = null;
    };
  }, [model, reduce]);
  // The overlay panel (w-96 + right-4) covers the canvas's right edge in full screen; the camera centres in what is left.
  const insetRight = full && selected ? 400 : 0;
  useEffect(() => {
    engine.current?.update({ mode, query, filters, selectedId: selected, insetRight });
  }, [mode, query, filters, selected, insetRight, model, reduce]);

  const panel = <Panel model={model} selectedId={selected} agenda={agenda} agendaError={agendaError} onSelect={setSelected} />;
  return (
    <div ref={root} className={full ? 'relative h-full bg-bg' : 'grid gap-5 lg:grid-cols-[1fr_24rem]'}>
      <Card className={`relative overflow-hidden ${full ? 'h-full rounded-none border-0' : ''}`}>
        <div ref={wrap} className={full ? 'relative h-full' : 'relative h-[68vh] min-h-[480px]'}>
          <canvas ref={canvas} role="img" aria-label={t('Graphe des sujets, sources et tags', 'Graph of topics, sources and tags')} className="absolute inset-0 block h-full w-full cursor-grab touch-none" />
          <div className="absolute left-4 top-4 flex flex-col items-start gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setSelected(firstMatch(model, query, filters)?.id ?? null);
              }}
              placeholder={t('Chercher un sujet, tag, source…', 'Search a topic, tag, source…')}
              aria-label={t('Chercher dans le graphe', 'Search the graph')}
              className="w-64 rounded-full border border-border bg-surface/90 px-4 py-1.5 text-sm outline-none focus:border-accent"
            />
            <div role="group" aria-label={t('Disposition', 'Layout')} className="flex rounded-full border border-border bg-surface/90 p-0.5">
              {MODES.map(([m, l]) => (
                <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)} className={`btn rounded-full px-3 py-1 text-xs font-semibold ${mode === m ? 'bg-accent text-accent-fg' : 'text-muted'}`}>
                  {l}
                </button>
              ))}
            </div>
            <div role="group" aria-label={t('Filtres', 'Filters')} className="flex flex-col items-start gap-1.5">
              {FILTERS.map(([k, l, mark]) => (
                <button key={k} type="button" aria-pressed={filters[k]} onClick={() => setFilters((f) => ({ ...f, [k]: !f[k] }))} className={`btn flex items-center gap-2 rounded-full border border-border px-3 py-1 text-xs font-medium ${filters[k] ? 'bg-surface/90 text-fg' : 'bg-surface/50 text-muted'}`}>
                  <span className={filters[k] ? '' : 'opacity-40'}>{mark}</span>
                  {l}
                </button>
              ))}
            </div>
          </div>
          <details className="group disclosure absolute bottom-4 left-4 max-w-[22rem] rounded-2xl border border-border bg-surface/90 px-3 py-2 text-xs">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 font-semibold [&::-webkit-details-marker]:hidden">
              {roots.map((n) => (
                <span key={n.id} title={n.label} className="inline-flex h-5 w-5 items-center justify-center rounded-full" style={{ background: hueCss(n) }}>
                  <Icon name={n.icon} size={11} className="text-bg" />
                </span>
              ))}
              <span className="ml-1 text-muted group-open:text-fg">{t('Légende', 'Legend')}</span>
              <Icon name="chevronRight" size={14} className="text-muted transition-transform duration-200 ease-out group-open:rotate-90 motion-reduce:transition-none" />
            </summary>
            <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
              {roots.map((n) => (
                <p key={n.id} className="flex items-center gap-2">
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full" style={{ background: hueCss(n) }}>
                    <Icon name={n.icon} size={10} className="text-bg" />
                  </span>
                  {n.label}
                </p>
              ))}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 border-t border-border pt-2">
              {FILTERS.map(([k, l, mark]) => (
                <p key={k} className="flex items-center gap-2">{mark}{k === 'local' ? t('Source locale', 'Local source') : k === 'external' ? t('Source externe', 'External source') : k === 'tags' ? 'Tag' : l}</p>
              ))}
            </div>
          </details>
          <p className="pointer-events-none absolute bottom-4 right-4 text-xs text-muted">{t('molette : zoom · glisser : déplacer · double-clic : recadrer', 'wheel: zoom · drag: pan · double-click: fit')}</p>
          <div className="absolute right-4 top-4 flex gap-2">
            <button type="button" onClick={() => engine.current?.fit()} aria-label={t('Recadrer le graphe', 'Fit the graph')} title={t('Recadrer', 'Fit')} className={roundBtn}>
              <Icon name="locate" />
            </button>
            {document.fullscreenEnabled && (
              <button type="button" onClick={toggleFull} aria-pressed={full} aria-label={full ? t('Quitter le plein écran', 'Exit full screen') : t('Plein écran', 'Full screen')} title={full ? t('Quitter le plein écran', 'Exit full screen') : t('Plein écran', 'Full screen')} className={roundBtn}>
                <Icon name={full ? 'minimize' : 'maximize'} />
              </button>
            )}
          </div>
        </div>
      </Card>
      {!full && <Card className="max-h-[68vh] min-h-[480px] overflow-y-auto p-5">{panel}</Card>}
      {full && selected && (
        <Card className="absolute bottom-4 right-4 top-16 w-96 max-w-[calc(100%-2rem)] overflow-y-auto p-5">
          <button type="button" onClick={() => setSelected(null)} aria-label={t('Fermer le panneau', 'Close the panel')} className="btn float-right ml-2 flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-surface-2 hover:text-fg">
            <Icon name="x" size={18} />
          </button>
          {panel}
        </Card>
      )}
    </div>
  );
}

export function GraphScreen() {
  const { data: graph, error } = useApi<GraphJson>(withScope('/ui/api/graph'));
  const { data: agenda, error: agendaError } = useApi<AgendaView>(withScope('/ui/api/agenda')); // the empty panel's default view; optional
  return (
    <div className="space-y-6">
      <Title text={t('Le', 'The')} accent="graph" />
      {error && <p role="alert">{t(`Graphe indisponible (${error}).`, `Graph unavailable (${error}).`)}</p>}
      {!graph && !error && <Loading />}
      {graph && (
        <Stagger>
          <GraphView graph={graph} agenda={agenda} agendaError={agendaError} />
        </Stagger>
      )}
    </div>
  );
}
