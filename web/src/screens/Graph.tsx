import { useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { useApi, withScope, type AgendaView } from '../api';
import { COLORS, DEFAULT_FILTERS, GraphEngine, buildModel, firstMatch, type Filters, type GraphJson, type Mode } from '../graph/engine';
import { Panel } from '../graph/Panel';
import { Card, Stagger, Title } from '../motion-kit';

const MODES: Array<[Mode, string]> = [['neural', 'Réseau'], ['constellation', 'Constellation'], ['lineage', 'Lignée']];
const FILTERS: Array<[keyof Filters, string, string]> = [
  ['high', 'Sensibilité haute', COLORS.high],
  ['local', 'Locales', COLORS.local],
  ['external', 'Externes', COLORS.external],
  ['tags', 'Tags', COLORS.tag],
];
const LEGEND: Array<[string, string]> = [['Sujet', COLORS.topic], ['Sensibilité haute 🔒', COLORS.high], ['Source locale', COLORS.local], ['Source externe', COLORS.external], ['Tag', COLORS.tag]];

function Dot({ color }: { color: string }) {
  return <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />;
}

function GraphView({ graph, agenda, agendaError }: { graph: GraphJson; agenda: AgendaView | null; agendaError: string | null }) {
  const reduce = useReducedMotion();
  const model = useMemo(() => buildModel(graph), [graph]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const engine = useRef<GraphEngine | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('neural');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);

  useEffect(() => {
    if (!canvas.current || !wrap.current) return;
    const e = new GraphEngine(canvas.current, wrap.current, model, setSelected, reduce !== true);
    engine.current = e;
    e.start();
    // Dev-only (stripped from the production build): ?select=<node id> opens its panel, for screenshots.
    const pick = import.meta.env.DEV ? new URLSearchParams(location.search).get('select') : null;
    if (pick && model.byId[pick]) setSelected(pick);
    return () => {
      e.stop();
      engine.current = null;
    };
  }, [model, reduce]);
  useEffect(() => {
    const e = engine.current;
    if (e) Object.assign(e, { mode, query, filters, selectedId: selected });
  }, [mode, query, filters, selected, model, reduce]);

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_24rem]">
      <Card className="relative overflow-hidden">
        <div ref={wrap} className="relative h-[68vh] min-h-[480px]">
          <canvas ref={canvas} role="img" aria-label="Graphe des sujets, sources et tags" className="absolute inset-0 block h-full w-full cursor-grab touch-none" />
          <div className="absolute left-4 top-4 flex flex-col items-start gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setSelected(firstMatch(model, query, filters)?.id ?? null);
              }}
              placeholder="Chercher un sujet, tag, source…"
              aria-label="Chercher dans le graphe"
              className="w-64 rounded-full border border-forest-900/15 bg-white/90 px-4 py-1.5 text-sm outline-none focus:border-forest-700"
            />
            <div role="group" aria-label="Disposition" className="flex rounded-full border border-forest-900/15 bg-white/90 p-0.5">
              {MODES.map(([m, l]) => (
                <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)} className={`rounded-full px-3 py-1 text-xs font-semibold ${mode === m ? 'bg-forest-900 text-mint-100' : 'text-forest-700'}`}>
                  {l}
                </button>
              ))}
            </div>
            <div role="group" aria-label="Filtres" className="flex flex-col items-start gap-1.5">
              {FILTERS.map(([k, l, c]) => (
                <button key={k} type="button" aria-pressed={filters[k]} onClick={() => setFilters((f) => ({ ...f, [k]: !f[k] }))} className={`flex items-center gap-2 rounded-full border border-forest-900/15 px-3 py-1 text-xs font-medium ${filters[k] ? 'bg-white/90' : 'bg-white/40 text-forest-950/50'}`}>
                  <span style={{ opacity: filters[k] ? 1 : 0.4 }}><Dot color={c} /></span>
                  {l}
                </button>
              ))}
            </div>
          </div>
          <div className="absolute bottom-4 left-4 rounded-2xl border border-forest-900/10 bg-white/80 px-3 py-2 text-xs">
            {LEGEND.map(([l, c]) => (
              <p key={l} className="flex items-center gap-2 py-0.5"><Dot color={c} />{l}</p>
            ))}
          </div>
          <p className="absolute bottom-4 right-4 text-xs text-forest-700/60">molette : zoom · glisser : déplacer · clic : ouvrir</p>
        </div>
      </Card>
      <Card className="max-h-[68vh] min-h-[480px] overflow-y-auto p-5">
        <Panel model={model} selectedId={selected} agenda={agenda} agendaError={agendaError} onSelect={setSelected} />
      </Card>
    </div>
  );
}

export function GraphScreen() {
  const { data: graph, error } = useApi<GraphJson>(withScope('/ui/api/graph'));
  const { data: agenda, error: agendaError } = useApi<AgendaView>(withScope('/ui/api/agenda')); // the empty panel's default view; optional
  return (
    <div className="space-y-6">
      <Title text="Le" accent="graph" />
      {error && <p role="alert">Graphe indisponible ({error}).</p>}
      {!graph && !error && <p className="text-forest-700">Chargement…</p>}
      {graph && (
        <Stagger>
          <GraphView graph={graph} agenda={agenda} agendaError={agendaError} />
        </Stagger>
      )}
    </div>
  );
}
