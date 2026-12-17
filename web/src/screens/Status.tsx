import { useState, type ReactNode } from 'react';
import { useApi, type Me, type RunnerStatus, type StatusView } from '../api';
import { Loading } from '../Loading';
import { Card, RollingNumber, Stagger, Title } from '../motion-kit';

const nf = new Intl.NumberFormat('fr-FR');
const usd = (n: number) => `$${n.toFixed(2)}`;
const tokensText = (n: number) => (n >= 1_000_000 ? `${(n / 1e6).toFixed(1)} M` : n >= 10_000 ? `${Math.round(n / 1000)} k` : nf.format(n));
const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const uptime = (s: number) => (s >= 86_400 ? `${Math.floor(s / 86_400)} j ${Math.floor((s % 86_400) / 3600)} h` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`);

type Tone = 'ok' | 'warn' | 'danger' | 'idle';
const DOT: Record<Tone, string> = { ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', idle: 'bg-muted' };

function Dot({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${DOT[tone]}`} />
      {label}
    </span>
  );
}

/** Sign-in lives on the runner console (it accepts credentials, so it stays out of this read-only app). */
function AccountHead({ title, anchor, healthy }: { title: string; anchor: string; healthy: boolean }) {
  return (
    <p className="mb-1 flex justify-between gap-3 text-sm text-muted">
      {title}
      <a href={`/ui/runner/#${anchor}`} className={healthy ? 'hover:text-fg' : 'font-medium text-accent hover:underline'}>
        {healthy ? 'Gérer' : 'Reconnecter →'}
      </a>
    </p>
  );
}

function Kpi({ label, children, note }: { label: string; children: ReactNode; note?: string }) {
  return (
    <Card className="p-5">
      <p className="text-sm text-muted">{label}</p>
      <div className="big-number whitespace-nowrap">{children}</div>
      {note && <p className="mt-1 text-xs text-muted">{note}</p>}
    </Card>
  );
}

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
          {hb.errors ? <span className="text-danger"> · {hb.errors} en erreur</span> : null}
        </div>
      )}
      <svg
        viewBox={`0 0 ${W} ${H + 22}`}
        role="img"
        aria-label={`${label} : ${format(total)} ${unit} sur ${bars.length} jours`}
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
              <rect x={i * step + 1} y={H - h} width={Math.max(1, step - 2)} height={h} rx="1.5" className="fill-accent" />
              {he > 0 && <rect x={i * step + 1} y={H - he} width={Math.max(1, step - 2)} height={he} rx="1.5" className="fill-danger" />}
            </g>
          );
        })}
        <text x="0" y={H + 16} className="fill-muted text-[11px]">{dayLabel(bars[0]!.day)}</text>
        <text x={W} y={H + 16} textAnchor="end" className="fill-muted text-[11px]">{dayLabel(bars[bars.length - 1]!.day)}</text>
        <text x={W / 2} y={H + 16} textAnchor="middle" className="fill-muted text-[11px]">{realMax > 0 ? `max ${format(realMax)} ${unit}/jour` : 'aucune donnée'}</text>
      </svg>
    </figure>
  );
}

function HBars({ rows, unit }: { rows: Array<{ name: string; value: number; errors: number; extra?: string }>; unit: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (rows.length === 0) return <p className="text-sm text-muted">Aucun appel enregistré.</p>;
  return (
    <ul className="space-y-2">
      {rows.slice(0, 12).map((r) => (
        <li key={r.name} className="text-sm">
          <div className="flex justify-between gap-3">
            <span className="truncate font-medium">{r.name}</span>
            <span className="shrink-0 text-muted">
              {nf.format(r.value)} {unit}
              {r.errors > 0 && <span className="text-danger"> · {r.errors} err.</span>}
              {r.extra && ` · ${r.extra}`}
            </span>
          </div>
          <div className="mt-1 h-1.5 rounded-full bg-surface-2" aria-hidden>
            <div className="h-full rounded-full bg-accent-2" style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function claudeTone(c: RunnerStatus['claude']): { tone: Tone; text: string } {
  if (!c.signedIn) return { tone: 'danger', text: 'Non connecté' };
  if (c.expired) return { tone: 'warn', text: c.hasRefresh ? 'Jeton expiré, renouvellement au prochain run' : 'Jeton expiré, reconnexion nécessaire' };
  if (!c.hasRefresh && c.daysLeft !== null && c.daysLeft <= 14) return { tone: 'warn', text: `Expire dans ${c.daysLeft} j` };
  return { tone: 'ok', text: c.hasRefresh ? 'Connecté (renouvellement automatique)' : 'Connecté' };
}

function jobState(j: RunnerStatus['jobs'][number]): { tone: Tone; text: string } {
  if (j.running) return { tone: 'warn', text: 'en cours' };
  if (j.lastResult && !j.lastResult.ok) return { tone: 'danger', text: j.consecutiveFailures > 1 ? `erreur ×${j.consecutiveFailures}` : 'erreur' };
  if (!j.lastResult) return { tone: 'idle', text: 'jamais lancé' };
  return { tone: 'ok', text: 'ok' };
}

function RunnerSection({ runner }: { runner: RunnerStatus | 'unavailable' }) {
  if (runner === 'unavailable') {
    return (
      <Card className="p-6">
        <h2 className="text-lg">Runner</h2>
        <p className="mt-2 text-sm text-muted">Runner indisponible : ses jobs et sa consommation ne sont pas lisibles pour l’instant.</p>
      </Card>
    );
  }
  const claude = claudeTone(runner.claude);
  const ig = runner.instagram;
  return (
    <Card className="space-y-5 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg">Runner</h2>
        <a href="/ui/runner/" className="rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent">Ouvrir la console runner</a>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-xl bg-surface-2 p-4">
          <AccountHead title="Compte Claude" anchor="claude-account" healthy={claude.tone === 'ok'} />
          <Dot tone={claude.tone} label={claude.text} />
        </div>
        <div className="rounded-xl bg-surface-2 p-4">
          <AccountHead title="Instagram" anchor="instagram-account" healthy={ig.ok} />
          {ig.ok ? (
            <Dot tone="ok" label={`Session valide${ig.username ? ` (@${ig.username})` : ''}`} />
          ) : ig.checkedAt ? (
            <Dot tone="danger" label={`Déconnecté (vérifié ${when(ig.checkedAt)})`} />
          ) : (
            <Dot tone="idle" label="Non vérifié" />
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Jobs du runner : état, dernier et prochain passage, consommation sur 30 jours</caption>
          <thead className="text-muted">
            <tr>
              <th scope="col" className="py-2 pr-3 font-normal">Job</th>
              <th scope="col" className="pr-3 font-normal">État</th>
              <th scope="col" className="pr-3 font-normal">Dernier passage</th>
              <th scope="col" className="pr-3 font-normal">Prochain</th>
              <th scope="col" className="pr-3 text-right font-normal">30 j : passages</th>
              <th scope="col" className="pr-3 text-right font-normal">temps</th>
              <th scope="col" className="pr-3 text-right font-normal">tokens</th>
              <th scope="col" className="text-right font-normal">≈ $</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {runner.jobs.map((j) => {
              const st = jobState(j);
              const sp = runner.spend30[j.id];
              return (
                <tr key={j.id}>
                  <td className="py-2 pr-3 font-medium">{j.id}</td>
                  <td className="pr-3">
                    <Dot tone={st.tone} label={st.text} />
                    {st.tone === 'danger' && j.lastResult?.message && (
                      <p className="mt-0.5 max-w-xs truncate text-xs text-danger" title={j.lastResult.message}>{j.lastResult.message}</p>
                    )}
                  </td>
                  <td className="pr-3" title={j.lastResult?.message || undefined}>{when(j.lastRunAt)}</td>
                  <td className="pr-3">{j.manual ? 'manuel' : when(j.nextRunAt)}</td>
                  <td className="pr-3 text-right">{sp ? nf.format(sp.runs) : '0'}</td>
                  <td className="pr-3 text-right">{sp ? minutes(sp.ms) : '—'}</td>
                  <td className="pr-3 text-right">{sp ? tokensText(sp.tokensIn + sp.tokensOut) : '—'}</td>
                  <td className="text-right">{sp ? sp.costUsd.toFixed(2) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function StatusScreen({ me = null, meFailed = false }: { me?: Me | null; meFailed?: boolean }) {
  const { data, error } = useApi<StatusView>('/ui/api/status');
  const wantRunner = me?.runner === true;
  const runnerReq = useApi<RunnerStatus>(wantRunner ? '/ui/runner/status.json' : null);
  const forbidden = error?.endsWith(': 403') === true;
  const runner: RunnerStatus | 'unavailable' | null =
    meFailed || (me && !wantRunner) || runnerReq.error ? 'unavailable' : !me ? null : runnerReq.data;

  return (
    <div className="space-y-6">
      <Title text="État des" accent="services" />
      {forbidden && <p role="alert">Cette page est réservée aux sessions complètes.</p>}
      {error && !forbidden && <p role="alert">Statut indisponible ({error}).</p>}
      {!data && !error && <Loading />}
      {data && <StatusBody data={data} runner={runner} />}
    </div>
  );
}

function StatusBody({ data, runner }: { data: StatusView; runner: RunnerStatus | 'unavailable' | null }) {
  const up = data.services.filter((s) => s.probe?.ok).length;
  const r = runner && runner !== 'unavailable' ? runner : null;
  const spend = r ? Object.values(r.spend30) : [];
  const tokens = spend.reduce((a, s) => a + s.tokensIn + s.tokensOut, 0);
  const cost = spend.reduce((a, s) => a + s.costUsd, 0);
  const inError = r ? r.jobs.filter((j) => j.lastResult && !j.lastResult.ok).length : 0;
  const calls = data.tools.daily.reduce((a, d) => a + d.calls, 0);
  const costBars: Bar[] = r
    ? lastDays(r.at.slice(0, 10), 30).map((day) => ({ day, value: r.daily.find((d) => d.day === day)?.costUsd ?? 0 }))
    : [];
  return (
    <Stagger className="space-y-5">
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-5">
        <Kpi label="Services joignables">{up}/{data.services.length}</Kpi>
        <Kpi label="Jobs en erreur">{r ? <RollingNumber value={inError} pad={1} /> : '—'}</Kpi>
        <Kpi label="Tokens Claude, 30 j" note="runs du runner uniquement">{r ? tokensText(tokens) : '—'}</Kpi>
        <Kpi label="Coût ≈, 30 j" note="prix API, payé par l’abonnement">{r ? usd(cost) : '—'}</Kpi>
        <Kpi label="Appels d’outils, 30 j"><RollingNumber value={calls} pad={1} /></Kpi>
      </div>

      <Card className="p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg">Services</h2>
          <p className="text-sm text-muted">
            brain v{data.brain.version}, actif depuis {uptime(data.brain.uptimeSec)} · digest ntfy {data.ntfy ? 'configuré' : 'non configuré'} · recherche mémoire{' '}
            {data.memory.enabled ? `activée (${nf.format(data.memory.notes ?? 0)} notes)` : 'désactivée'}
          </p>
        </div>
        <ul className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {data.services.map((s) => {
            const tone: Tone = s.probe === null ? 'idle' : s.probe.ok ? 'ok' : 'danger';
            return (
              <li key={s.id} className="rounded-xl bg-surface-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{s.id}</span>
                  <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted">{s.external ? 'externe' : 'local'}</span>
                </div>
                <div className="mt-2">
                  <Dot tone={tone} label={s.probe === null ? 'non vérifié' : s.probe.ok ? `joignable · ${s.probe.ms} ms` : 'en échec'} />
                </div>
                {s.probe?.detail && <p className="mt-1 text-xs break-words text-muted">{s.probe.detail}</p>}
                <p className="mt-2 text-xs text-muted">{s.capabilities.join(' · ') || 'aucune capacité'}</p>
              </li>
            );
          })}
        </ul>
      </Card>

      {runner === null ? <Loading /> : <RunnerSection runner={runner} />}

      <div className="grid gap-5 lg:grid-cols-2">
        <Card className="p-6">
          <h2 className="mb-3 text-lg">Coût quotidien du runner</h2>
          {r ? <BarChart bars={costBars} label="Coût quotidien estimé du runner" unit="$" format={(n) => n.toFixed(2)} /> : <p className="text-sm text-muted">Runner indisponible.</p>}
        </Card>
        <Card className="p-6">
          <h2 className="mb-3 text-lg">Appels d’outils par jour</h2>
          <BarChart
            bars={data.tools.daily.map((d) => ({ day: d.day, value: d.calls, errors: d.errors }))}
            label="Appels d’outils du brain par jour (erreurs en rouge)"
            unit="appels"
          />
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card className="p-6">
          <h2 className="mb-3 text-lg">Par outil</h2>
          <HBars unit="appels" rows={data.tools.byTool.map((t) => ({ name: t.tool, value: t.calls, errors: t.errors, extra: `moy. ${t.avgMs} ms` }))} />
        </Card>
        <Card className="p-6">
          <h2 className="mb-3 text-lg">Par client</h2>
          <HBars unit="appels" rows={data.tools.byClient.map((c) => ({ name: c.client, value: c.calls, errors: c.errors }))} />
        </Card>
      </div>
    </Stagger>
  );
}
