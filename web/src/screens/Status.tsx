import { useState } from 'react';
import { useApi, type Me, type ProbeResult, type RunnerStatus, type ServiceEvent, type StatusView } from '../api';
import { Loading } from '../Loading';
import { Dialog, ToneBadge, claudeTone, igState, nf, tokensText, usd, when, type Tone } from '../runner-kit';
import { Link } from '../router';
import { Icon, type IconName } from '../icons';
import { Card, CountUp, Kpi, RollingNumber, Stagger, Title } from '../motion-kit';
import { Bar as FillBar } from '../portfolio/ui';
import { failing, jobMeta } from '../jobs/model';
import { LOCALE, t as tr } from '../i18n';

const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', timeZone: 'UTC' });
const uptime = (s: number) => (s >= 86_400 ? `${Math.floor(s / 86_400)} ${tr('j', 'd')} ${Math.floor((s % 86_400) / 3600)} h` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`);

/** Zero-filled series over the `days` ending at `end` (UTC `YYYY-MM-DD`). */
export function lastDays(end: string, days: number): string[] {
  const t = Date.parse(`${end}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => new Date(t - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

interface Bar {
  day: string;
  value: number;
  errors?: number;
}

// Bars grow from the baseline on first paint (CSS only, static under reduced motion).
const GROW = 'origin-bottom [transform-box:fill-box] transition-transform duration-500 ease-out starting:scale-y-0 motion-reduce:transition-none';

/** Plain SVG bars; `errors` (when set) is the part of `value` drawn in the danger colour. */
function BarChart({ bars, label, unit, format = nf.format }: { bars: Bar[]; label: string; unit: string; format?: (n: number) => string }) {
  const realMax = Math.max(0, ...bars.map((b) => b.value));
  const max = realMax > 0 ? realMax : 1; // scale only; the label shows the real max
  const W = 600;
  const H = 120;
  const step = W / bars.length;
  const total = bars.reduce((a, b) => a + b.value, 0);
  const [hover, setHover] = useState<number | null>(null);
  const hb = hover === null ? undefined : bars[hover];
  return (
    <figure className="relative">
      {hb && (
        <div
          role="tooltip"
          className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs shadow-lg"
          // Clamped so the first and last bars' tooltips stay inside the card.
          style={{ left: `${Math.min(88, Math.max(12, ((hover! + 0.5) / bars.length) * 100))}%` }}
        >
          <span className="text-muted">{dayLabel(hb.day)}</span> · <span className="font-medium">{format(hb.value)} {unit}</span>
          {hb.errors ? <span className="text-danger"> · {tr(`${hb.errors} en erreur`, `${hb.errors} failed`)}</span> : null}
        </div>
      )}
      <svg
        viewBox={`0 0 ${W} ${H + 22}`}
        role="img"
        aria-label={tr(`${label} : ${format(total)} ${unit} sur ${bars.length} jours`, `${label}: ${format(total)} ${unit} over ${bars.length} days`)}
        className="w-full"
        onPointerLeave={() => setHover(null)}
      >
        <title>{label}</title>
        <line x1="0" x2={W} y1={H} y2={H} className="stroke-border" />
        {bars.map((b, i) => {
          const h = (b.value / max) * H;
          const he = ((b.errors ?? 0) / max) * H;
          const dim = hover !== null && hover !== i;
          return (
            <g key={b.day} onPointerEnter={() => setHover(i)} className={`cursor-default transition-opacity duration-150 ${dim ? 'opacity-40' : ''}`}>
              <rect x={i * step} y={0} width={step} height={H} fill="transparent" />
              {hover === i && <rect x={i * step} y={0} width={step} height={H} rx="2" className="fill-surface-2" />}
              <rect x={i * step + 1} y={H - h} width={Math.max(1, step - 2)} height={h} rx="1.5" className={`fill-accent ${GROW}`} />
              {he > 0 && <rect x={i * step + 1} y={H - he} width={Math.max(1, step - 2)} height={he} rx="1.5" className={`fill-danger ${GROW}`} />}
            </g>
          );
        })}
        <text x="0" y={H + 16} className="fill-muted text-[11px]">{dayLabel(bars[0]!.day)}</text>
        <text x={W} y={H + 16} textAnchor="end" className="fill-muted text-[11px]">{dayLabel(bars[bars.length - 1]!.day)}</text>
        <text x={W / 2} y={H + 16} textAnchor="middle" className="fill-muted text-[11px]">{realMax > 0 ? tr(`max ${format(realMax)} ${unit}/jour`, `max ${format(realMax)} ${unit}/day`) : tr('aucune donnée', 'no data')}</text>
      </svg>
    </figure>
  );
}

function HBars({ rows, unit = '', format = nf.format, empty = tr('Aucun appel enregistré.', 'No calls recorded.'), className = '' }: { rows: Array<{ name: string; value: number; errors?: number; extra?: string }>; unit?: string; format?: (n: number) => string; empty?: string; className?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (rows.length === 0) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul className={`space-y-2 ${className}`}>
      {rows.slice(0, 12).map((r) => (
        <li key={r.name} className="text-sm">
          <div className="flex flex-wrap justify-between gap-x-3">
            <span className="truncate font-medium">{r.name}</span>
            <span className="shrink-0 text-muted">
              {format(r.value)}{unit && ` ${unit}`}
              {!!r.errors && <span className="text-danger"> · {r.errors} {tr('err.', 'err.')}</span>}
              {r.extra && ` · ${r.extra}`}
            </span>
          </div>
          <div className="mt-1"><FillBar value={(r.value / max) * 100} /></div>
        </li>
      ))}
    </ul>
  );
}

type Avail = 'loading' | 'absent' | 'failed' | RunnerStatus;

const ADAPTER_ICON: Record<string, IconName> = { obsidian: 'notebook', paperless: 'fileStack', github: 'gitBranch', immich: 'images', runner: 'chartLine' };

interface ServiceTile {
  key: string;
  icon: IconName;
  name: string;
  tone: Tone;
  text: string;
  to?: string;
  chip?: string;
  detail?: string;
  caps?: string;
  /** Brain sources only: what the details dialog shows. */
  info?: { probe: ProbeResult | null; events: ServiceEvent[] };
}

/** Plain-language cause of a failed check; the brain only ever sends these safe forms. */
export function explain(detail: string | undefined): string | null {
  const code = Number(/^HTTP (\d{3})$/.exec(detail ?? '')?.[1] ?? 0);
  if (detail === 'clé refusée' || code === 401) return tr('La clé ou le jeton est refusé : invalide, révoqué ou expiré. Générez-en un nouveau et mettez à jour la variable d’environnement du brain.', 'The key or token is refused: invalid, revoked or expired. Generate a new one and update the brain’s environment variable.');
  if (code === 403) return tr('La clé est reconnue mais n’a pas le droit d’appeler ce point d’accès : vérifiez ses permissions (clé API à droits restreints, par exemple).', 'The key is recognised but not allowed to call this endpoint: check its permissions (a restricted API key, for example).');
  if (code === 404) return tr('Point d’accès introuvable : l’URL configurée est sans doute fausse (préfixe /api ?) ou l’API du service a changé.', 'Endpoint not found: the configured URL is probably wrong (/api prefix?) or the service’s API changed.');
  if (code === 429) return tr('Trop de requêtes : le service limite le débit. Cela repasse en général tout seul.', 'Too many requests: the service is rate-limiting. This usually clears up by itself.');
  if (code >= 500) return tr('Le service répond, mais en erreur : regardez ses propres journaux (conteneur, base de données).', 'The service answers, but with an error: check its own logs (container, database).');
  if (detail === 'délai dépassé' || detail === 'timed out') return tr('Pas de réponse en 5 s : service surchargé, en cours de démarrage, ou réseau lent.', 'No answer within 5 s: service overloaded, starting up, or slow network.');
  if (detail === 'injoignable' || detail === 'unreachable') return tr('Connexion impossible : conteneur arrêté, mauvaise adresse ou port, DNS, ou certificat refusé.', 'Cannot connect: container stopped, wrong address or port, DNS, or certificate refused.');
  return null;
}

const KIND: Record<ServiceEvent['kind'], string> = { probe: tr('Vérification', 'Check'), search: tr('Recherche', 'Search'), agenda: tr('Agenda', 'Agenda') };
const INFO_ICON: Record<Tone, { name: IconName; cls: string }> = {
  ok: { name: 'info', cls: 'text-muted' },
  warn: { name: 'alert', cls: 'text-warn' },
  danger: { name: 'alert', cls: 'text-danger' },
  idle: { name: 'circleHelp', cls: 'text-muted' },
};

function ServiceDialog({ t, onClose }: { t: ServiceTile; onClose: () => void }) {
  const probe = t.info?.probe ?? null;
  const events = t.info?.events ?? [];
  const why = probe && !probe.ok ? explain(probe.detail) : null;
  return (
    <Dialog title={tr(`Détails : ${t.name}`, `Details: ${t.name}`)} onClose={onClose} className="max-w-lg">
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <ToneBadge glyph={t.icon} tone={t.tone} small />
          <div className="min-w-0 flex-1">
            <h2 className="text-lg capitalize">{t.name}</h2>
            <p className="text-sm text-muted">{t.text}{probe?.detail ? ` · ${probe.detail}` : ''}</p>
          </div>
          <button type="button" aria-label={tr('Fermer', 'Close')} onClick={onClose} className="btn rounded-full p-1 text-muted hover:text-fg"><Icon name="x" /></button>
        </div>
        {why && (
          <div className="rounded-xl border border-danger/50 bg-danger/10 p-3 text-sm">
            <p className="font-medium">{tr('Cause probable', 'Probable cause')}</p>
            <p className="mt-1">{why}</p>
          </div>
        )}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          <div><dt className="text-xs text-muted">{tr('Dernière vérification', 'Last check')}</dt><dd>{when(probe?.at ?? null)}</dd></div>
          <div><dt className="text-xs text-muted">{tr('Temps de réponse', 'Response time')}</dt><dd>{probe ? `${probe.ms} ms` : '—'}</dd></div>
          <div><dt className="text-xs text-muted">{tr('Type', 'Type')}</dt><dd>{t.chip ?? '—'}</dd></div>
          <div><dt className="text-xs text-muted">{tr('Capacités', 'Capabilities')}</dt><dd>{t.caps ?? '—'}</dd></div>
        </dl>
        <section>
          <h3 className="font-medium">{tr('Journal', 'Log')}</h3>
          {events.length === 0 ? (
            <p className="mt-1 text-sm text-muted">{tr('Aucun incident depuis le démarrage du brain.', 'No incident since the brain started.')}</p>
          ) : (
            <ul className="mt-2 divide-y divide-border text-sm">
              {events.map((e, i) => (
                <li key={i} className="flex items-start gap-2 py-1.5">
                  <Icon name={e.ok ? 'circleCheck' : 'circleX'} size={16} className={`mt-0.5 ${e.ok ? 'text-ok' : 'text-danger'}`} />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{KIND[e.kind]}</span> · {e.detail}
                    {!e.ok && explain(e.detail) && <span className="block text-xs text-muted">{explain(e.detail)}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-muted">{when(e.at)}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-muted">{tr('Gardé en mémoire par le brain, vidé à son redémarrage. Le journal complet est la sortie d’erreur du conteneur brain.', 'Kept in memory by the brain, cleared when it restarts. The full log is the brain container’s error output.')}</p>
        </section>
        {t.to && <Link to={t.to} className="inline-flex items-center gap-1.5 text-sm text-accent hover:underline">{tr('Voir dans le graphe', 'View in the graph')}<Icon name="arrowRight" size={14} /></Link>}
      </div>
    </Dialog>
  );
}

function tiles(data: StatusView, runner: Avail): ServiceTile[] {
  const out: ServiceTile[] = data.services.map((s) => ({
    key: s.id,
    icon: ADAPTER_ICON[s.id] ?? 'plug',
    name: s.id,
    tone: s.probe === null ? 'idle' : s.probe.ok ? 'ok' : 'danger',
    text: s.probe === null ? tr('non vérifié', 'not checked') : s.probe.ok ? tr(`joignable · ${s.probe.ms} ms`, `reachable · ${s.probe.ms} ms`) : tr('en échec', 'failing'),
    chip: s.external ? tr('externe', 'external') : tr('local', 'local'),
    detail: s.probe?.detail,
    caps: s.capabilities.join(' · ') || tr('aucune capacité', 'no capability'),
    to: `/graph#adapter:${s.id}`, // the graph opens focused on this source
    info: { probe: s.probe, events: s.events ?? [] },
  }));
  // Named "Jobs", not "Runner": the brain lists its own `runner` adapter among the services above.
  if (runner === 'absent') out.push({ key: 'jobs', icon: 'server', name: 'Jobs', tone: 'idle', text: tr('Non disponible pour cette session', 'Not available for this session') });
  else if (runner === 'failed') out.push({ key: 'jobs', icon: 'server', name: 'Jobs', tone: 'danger', text: tr('Runner indisponible', 'Runner unavailable'), to: '/jobs' });
  else if (runner !== 'loading') {
    const bad = runner.jobs.filter(failing).length;
    const n = runner.jobs.length;
    out.push({ key: 'jobs', icon: 'server', name: 'Jobs', tone: bad ? 'warn' : 'ok', text: bad ? tr(`${bad} en erreur sur ${n}`, `${bad} failing out of ${n}`) : tr(`${n} job${n > 1 ? 's' : ''}, aucun en erreur`, `${n} job${n > 1 ? 's' : ''}, none failing`), to: '/jobs' });
    out.push({ key: 'claude', icon: 'claude', name: 'Claude', ...claudeTone(runner.claude), to: '/jobs#claude-account' });
    out.push({ key: 'instagram', icon: 'instagram', name: 'Instagram', ...igState(runner.instagram), to: '/jobs#instagram-account' });
  }
  return out;
}

function TileView({ t }: { t: ServiceTile }) {
  const [open, setOpen] = useState(false);
  const mark = INFO_ICON[t.tone];
  const body = (
    <>
      <ToneBadge glyph={t.icon} tone={t.tone} small lift={!!t.to} />
      <span className="min-w-0 flex-1">
        <span className={`flex flex-wrap items-center justify-between gap-x-2 ${t.info ? 'pr-8' : ''}`}>
          <span className="font-medium capitalize">{t.name}</span>
          {t.chip && <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted">{t.chip}</span>}
        </span>
        <span className="block text-sm text-muted">{t.text}</span>
        {t.detail && <span className="mt-1 block text-xs break-words text-muted">{t.detail}</span>}
        {t.caps && <span className="mt-1 block text-xs text-muted">{t.caps}</span>}
      </span>
      {t.to && <Icon name="arrowRight" size={16} className="shrink-0 text-muted" />}
    </>
  );
  const cls = 'flex min-w-0 flex-1 items-center gap-3 rounded-xl border border-transparent bg-surface-2 p-4';
  return (
    <li className="relative flex">
      {t.to ? <Link to={t.to} className={`btn group ${cls} hover:border-accent/50`}>{body}</Link> : <div className={cls}>{body}</div>}
      {t.info && (
        <button type="button" aria-haspopup="dialog" aria-label={tr(`Détails : ${t.name}`, `Details: ${t.name}`)} onClick={() => setOpen(true)} className={`btn absolute top-2 right-2 rounded-full p-1.5 hover:bg-surface hover:text-fg ${mark.cls}`}>
          <Icon name={mark.name} size={16} />
        </button>
      )}
      {open && <ServiceDialog t={t} onClose={() => setOpen(false)} />}
    </li>
  );
}

export function StatusScreen({ me = null, meFailed = false }: { me?: Me | null; meFailed?: boolean }) {
  const { data, error } = useApi<StatusView>('/ui/api/status');
  const wantRunner = me?.runner === true;
  const runnerReq = useApi<RunnerStatus>(wantRunner ? '/ui/runner/status.json' : null);
  const forbidden = error?.endsWith(': 403') === true;
  const runner: Avail = meFailed ? 'failed' : !me ? 'loading' : !wantRunner ? 'absent' : runnerReq.error ? 'failed' : (runnerReq.data ?? 'loading');

  return (
    <div className="space-y-6">
      <Title text={tr('État des', 'Service')} accent={tr('services', 'status')} />
      {forbidden && <p role="alert">{tr('Cette page est réservée aux sessions complètes.', 'This page is reserved for full sessions.')}</p>}
      {error && !forbidden && <p role="alert">{tr(`Statut indisponible (${error}).`, `Status unavailable (${error}).`)}</p>}
      {!data && !error && <Loading />}
      {data && <StatusBody data={data} runner={runner} />}
    </div>
  );
}

function StatusBody({ data, runner }: { data: StatusView; runner: Avail }) {
  const r = typeof runner === 'string' ? null : runner;
  const list = tiles(data, runner);
  const services = list.filter((t) => t.key !== 'jobs'); // the Jobs tile is a summary link, not a service
  const up = services.filter((t) => t.tone === 'ok' || t.tone === 'warn').length;
  const spend = r ? Object.entries(r.spend30) : [];
  const tokens = spend.reduce((a, [, s]) => a + s.tokensIn + s.tokensOut, 0);
  const cost = spend.reduce((a, [, s]) => a + s.costUsd, 0);
  const calls = data.tools.daily.reduce((a, d) => a + d.calls, 0);
  const costBars: Bar[] = r
    ? lastDays(r.at.slice(0, 10), 30).map((day) => ({ day, value: r.daily.find((d) => d.day === day)?.costUsd ?? 0 }))
    : [];
  const byJob = spend
    .sort(([, a], [, b]) => b.costUsd - a.costUsd)
    .map(([id, s]) => {
      const job = r!.jobs.find((j) => j.id === id);
      // Runs and minutes per job are on its Jobs card; tokens are shown nowhere else.
      return { name: job ? jobMeta(job).title : id, value: s.costUsd, extra: `${tokensText(s.tokensIn + s.tokensOut)} tokens` };
    });
  return (
    <Stagger className="space-y-5">
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label={tr('Services opérationnels', 'Services up')}>{`${up}/${services.length}`}</Kpi>
        <Kpi label={tr('Appels d’outils, 30 j', 'Tool calls, 30 d')}><RollingNumber value={calls} pad={1} /></Kpi>
        <Kpi label={tr('Tokens Claude, 30 j', 'Claude tokens, 30 d')} note={tr('runs du runner uniquement', 'runner runs only')}>{r ? <CountUp value={tokens} format={tokensText} /> : '—'}</Kpi>
        <Kpi label={tr('Coût ≈, 30 j', 'Cost ≈, 30 d')} note={tr('prix API, payé par l’abonnement', 'API price, covered by the subscription')}>{r ? <CountUp value={cost} format={usd} /> : '—'}</Kpi>
      </div>

      <Card className="p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg">{tr('Services', 'Services')}</h2>
          <p className="text-sm text-muted">
            brain v{data.brain.version}, {tr('actif depuis', 'up for')} {uptime(data.brain.uptimeSec)} · {tr('digest ntfy', 'ntfy digest')} {data.ntfy ? tr('configuré', 'configured') : tr('non configuré', 'not configured')} · {tr('recherche mémoire', 'memory search')}{' '}
            {data.memory.enabled ? tr(`activée (${nf.format(data.memory.notes ?? 0)} notes)`, `enabled (${nf.format(data.memory.notes ?? 0)} notes)`) : tr('désactivée', 'disabled')}
          </p>
        </div>
        {/* grid-cols-1: an implicit column grows to its widest tile and overflows a phone */}
        <ul className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {list.map((t) => <TileView key={t.key} t={t} />)}
          {runner === 'loading' && [0, 1, 2].map((i) => <li key={i} aria-hidden className="skeleton h-[88px] rounded-xl" />)}
        </ul>
      </Card>

      {runner !== 'absent' && (
        <section className="space-y-3">
          <h2 className="text-lg">{tr('Runner · consommation sur 30 jours', 'Runner · usage over 30 days')}</h2>
          {runner === 'loading' ? (
            <Loading />
          ) : !r ? (
            <Card className="p-6"><p className="text-sm text-muted">{tr('Runner indisponible : ses jobs et sa consommation ne sont pas lisibles pour l’instant.', 'Runner unavailable: its jobs and usage cannot be read for now.')}</p></Card>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <Card className="p-6">
                <h3 className="mb-3 font-medium">{tr('Coût quotidien', 'Daily cost')}</h3>
                <BarChart bars={costBars} label={tr('Coût quotidien estimé du runner', 'Estimated daily runner cost')} unit="$" format={(n) => n.toFixed(2)} />
              </Card>
              <Card className="p-6">
                <h3 className="mb-3 font-medium">{tr('Par job', 'By job')}</h3>
                <HBars rows={byJob} format={usd} empty={tr('Aucune consommation enregistrée.', 'No usage recorded.')} />
              </Card>
            </div>
          )}
        </section>
      )}

      <section className="space-y-3">
        <h2 className="text-lg">{tr('Brain · appels d’outils sur 30 jours', 'Brain · tool calls over 30 days')}</h2>
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <Card className="p-6">
            <h3 className="mb-3 font-medium">{tr('Par jour', 'By day')}</h3>
            <BarChart
              bars={data.tools.daily.map((d) => ({ day: d.day, value: d.calls, errors: d.errors }))}
              label={tr('Appels d’outils du brain par jour (erreurs en rouge)', 'Brain tool calls per day (errors in red)')}
              unit={tr('appels', 'calls')}
            />
          </Card>
          <Card className="p-6">
            <h3 className="mb-3 font-medium">{tr('Par client', 'By client')}</h3>
            <HBars unit={tr('appels', 'calls')} rows={data.tools.byClient.map((c) => ({ name: c.client, value: c.calls, errors: c.errors }))} />
          </Card>
        </div>
        <Card className="p-6">
          <h3 className="mb-3 font-medium">{tr('Par outil', 'By tool')}</h3>
          <HBars unit={tr('appels', 'calls')} className="lg:grid lg:grid-cols-2 lg:gap-x-8 lg:gap-y-2 lg:space-y-0" rows={data.tools.byTool.map((t) => ({ name: t.tool, value: t.calls, errors: t.errors, extra: tr(`moy. ${t.avgMs} ms`, `avg. ${t.avgMs} ms`) }))} />
        </Card>
      </section>
    </Stagger>
  );
}
