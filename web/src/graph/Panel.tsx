import type { ReactNode } from 'react';
import { safeHttpUrl, useApi, withScope, type AgendaItem, type AgendaView, type TopicResources, type TopicSourceResult } from '../api';
import { Icon } from '../icons';
import { TopicChip } from '../topic';
import { Loading } from '../Loading';
import { COLORS, hueCss, parentSlug, type GraphModel, type SimNode } from './engine';
import { t } from '../i18n';

// Presentation copy for the known adapters. UI-only: the brain stays source-agnostic, an unknown id gets a generic label.
const ADAPTER_META: Record<string, { label: string; unit: string; desc: string }> = {
  obsidian: { label: 'Obsidian', unit: 'notes', desc: t('Vos notes, lues et écrites via la Local REST API. La seule source en écriture; les conventions sont appliquées à chaque écriture.', 'Your notes, read and written through the Local REST API. The only writable source; conventions are applied on every write.') },
  paperless: { label: 'Paperless', unit: 'documents', desc: t('Documents, en lecture et pose de tags. Bloqué pour les sujets à sensibilité haute.', 'Documents, read and tag-write. Blocked for high-sensitivity topics.') },
  github: { label: 'GitHub', unit: t('éléments', 'items'), desc: t('Dépôts et jalons, en lecture. Bloqué pour les sujets à sensibilité haute.', 'Repositories and milestones, read-only. Blocked for high-sensitivity topics.') },
  immich: { label: 'Immich', unit: 'photos', desc: t('Photos, en lecture et pose de tags. Bloqué pour les sujets à sensibilité haute.', 'Photos, read and tag-write. Blocked for high-sensitivity topics.') },
  runner: { label: t('Portefeuille', 'Portfolio'), unit: t('lignes', 'lines'), desc: t('Portefeuille du runner, en lecture; service interne au même stack.', 'The runner’s portfolio, read-only; internal service in the same stack.') },
};
const ameta = (id: string) => ADAPTER_META[id] ?? { label: id.charAt(0).toUpperCase() + id.slice(1), unit: t('éléments', 'items'), desc: t('Lecture via son API.', 'Read through its API.') };

/** An agenda item belongs to a topic, or to any of its descendants (mirrors the brain's lineage narrowing). */
export function agendaItemsFor(items: AgendaItem[], slug: string | null): AgendaItem[] {
  if (!slug) return items;
  return items.filter((it) => it.domain.some((d) => d === slug || d.startsWith(`${slug}/`)));
}

const label = 'text-xs font-semibold uppercase tracking-widest text-muted';
const box = 'rounded-2xl bg-surface-2 border border-border';

function Dot({ external }: { external: boolean }) {
  return <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${external ? 'bg-warn' : 'bg-ok'}`} />;
}

/** Link only when the uri is http(s); anything else (vault path, javascript:, data:) stays plain text. */
function Uri({ uri, children, className = '' }: { uri: string; children?: ReactNode; className?: string }) {
  const url = safeHttpUrl(uri);
  return url ? (
    <a href={url} target="_blank" rel="noopener noreferrer" className={`text-muted underline transition-colors hover:text-fg ${className}`}>
      {children ?? uri} <Icon name="arrowUpRight" size={12} />
    </a>
  ) : (
    <span className={`break-all text-muted ${className}`}>{children ?? uri}</span>
  );
}

const HighMark = () => <Icon name="lock" size={12} className="ml-1 text-danger" title={t('sensibilité haute', 'high sensitivity')} />;

function Pill({ node, onSelect }: { node: SimNode; onSelect: (id: string) => void }) {
  return (
    <button type="button" onClick={() => onSelect(node.id)} className={`${box} btn inline-flex items-center gap-2 px-3 py-1 text-sm font-semibold hover:border-accent/50 hover:text-accent`}>
      {node.type === 'topic' && <TopicChip icon={node.icon} color={hueCss(node)} size={18} />}
      {node.label}
    </button>
  );
}

function AgendaList({ items, model, onSelect }: { items: AgendaItem[]; model: GraphModel; onSelect: (id: string) => void }) {
  return (
    <ul className={`${box} divide-y divide-border px-3`}>
      {items.map((it, i) => {
        const slug = it.domain[0];
        const target = slug && model.topicSlug[slug] ? model.topicSlug[slug] : null;
        const label = ['due', 'remind', 'review', 'event'].includes(it.kind) ? it.text : `${it.text} — ${it.title}`;
        const when = (it.daysUntil < 0 ? t(`J+${-it.daysUntil}`, `${-it.daysUntil} d late`) : it.daysUntil === 0 ? t('aujourd’hui', 'today') : t(`dans ${it.daysUntil} j`, `in ${it.daysUntil} d`)) + (it.time ? ` · ${it.time}` : '');
        const external = model.byId[`adapter:${it.source}`]?.external ?? true;
        return (
          <li key={`${it.uri}${i}`} className="flex items-start gap-2 py-2 text-sm">
            {target ? <TopicChip icon={target.icon} color={hueCss(target)} size={18} title={target.label} /> : <span className="mt-1.5"><Dot external={external} /></span>}
            <div className="min-w-0 flex-1">
              {target ? (
                <button type="button" onClick={() => onSelect(target.id)} className="btn rounded text-left font-medium hover:underline">
                  {label}{it.high && <HighMark />}
                </button>
              ) : (
                <p className="font-medium">{label}{it.high && <HighMark />}</p>
              )}
              <Uri uri={it.uri} className="block text-xs" />
            </div>
            <span className={`shrink-0 text-xs font-semibold ${it.daysUntil < 0 ? 'text-danger' : 'text-muted'}`}>{when}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pop-in mt-5">
      <p className={`${label} mb-2`}>{title}</p>
      {children}
    </div>
  );
}

export function SourceCard({ s, model }: { s: TopicSourceResult; model: GraphModel }) {
  const md = ameta(s.adapterId);
  const external = model.byId[`adapter:${s.adapterId}`]?.external ?? true;
  const meta = !s.available ? t('non configuré', 'not configured') : s.gated ? <>{t('bloqué', 'blocked')}<HighMark /></> : s.warning ? t('indisponible', 'unavailable') : `${s.count ?? 0}${s.capped ? '+' : ''} ${md.unit}`;
  return (
    <div className={`${box} mb-3 overflow-hidden`}>
      <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <Dot external={external} />
        <span className="font-semibold">{md.label}</span>
        <span className="ml-auto text-xs text-muted">{meta}</span>
      </div>
      {s.warning && <p className="px-3 py-2 text-xs text-muted">{s.warning}</p>}
      {!s.warning && s.items && s.items.length > 0 && (
        <ul className="px-2 py-1">
          {s.items.map((it, i) => (
            <li key={`${it.uri}${i}`} className="px-1 py-1.5 text-sm">
              <Uri uri={it.uri} className="font-medium">{it.title}</Uri>
              {!safeHttpUrl(it.uri) && <p className="break-all text-xs text-muted">{it.uri}</p>}
              {it.excerpt && <p className="mt-0.5 text-xs text-muted">{it.excerpt}</p>}
            </li>
          ))}
        </ul>
      )}
      {!s.warning && s.available && !s.gated && !(s.items && s.items.length > 0) && (
        <p className="px-3 py-2 text-xs text-muted">
          {t('Aucun résultat', 'No results')}{s.filter && Object.keys(s.filter as object).length ? t(` (filtre : ${JSON.stringify(s.filter)})`, ` (filter: ${JSON.stringify(s.filter)})`) : ''}.
        </p>
      )}
    </div>
  );
}

function Head({ kicker, title, node }: { kicker: string; title: string; node?: SimNode }) {
  return (
    <>
      <p className="text-xs font-semibold text-muted">{kicker}</p>
      <h2 className="mt-1 flex items-center gap-2.5 text-2xl font-semibold leading-tight">
        {node?.type === 'topic' && (
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full" style={{ background: hueCss(node), boxShadow: `0 0 0 4px color-mix(in oklab, ${hueCss(node)} 25%, transparent)` }}>
            <Icon name={node.icon} size={18} className="text-bg" />
          </span>
        )}
        {node?.type === 'adapter' && (
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border-2 bg-surface" style={{ borderColor: node.external ? COLORS.external : COLORS.local, color: node.external ? COLORS.external : COLORS.local }}>
            <Icon name={node.icon} size={18} />
          </span>
        )}
        {title}
        {node?.high && <HighMark />}
      </h2>
    </>
  );
}

const badge = (cls: string, text: string) => <span className={`mt-3 inline-block rounded-full px-3 py-0.5 text-xs font-semibold ${cls}`}>{text}</span>;

export function TopicPanel({ node, model, agenda, onSelect }: { node: SimNode; model: GraphModel; agenda: AgendaItem[]; onSelect: (id: string) => void }) {
  const { data, error } = useApi<TopicResources | { error: string }>(withScope(`/ui/api/topic/${encodeURIComponent(node.slug)}`));
  const res = data && !('error' in data) ? data : null;
  const subs = model.nodes.filter((x) => x.type === 'topic' && x.sub && parentSlug(x.slug) === node.slug);
  const ag = agendaItemsFor(agenda, node.slug);
  return (
    <div>
      <Head kicker={node.slug} title={node.label} node={node} />
      {node.high ? badge('bg-danger/15 text-danger', t('sensibilité haute · local uniquement', 'high sensitivity · local only')) : badge('bg-accent/15 text-accent', t('normal', 'normal'))}
      {!data && !error && <Loading className="mt-5" />}
      {(error || (data && 'error' in data)) && <p role="alert" className="mt-5 text-sm">{error ?? (data as { error: string }).error}</p>}
      {res && (
        <>
          {res.persona && (
            <Section title="Persona">
              <p className="border-l-4 border-accent pl-3 text-sm italic leading-relaxed">{res.persona}</p>
            </Section>
          )}
          {res.routes_when && (
            <Section title={t('Routé quand', 'Routed when')}>
              <p className="text-sm text-muted">{res.routes_when}</p>
            </Section>
          )}
          {res.tags.length > 0 && (
            <Section title={t('Tags canoniques', 'Canonical tags')}>
              <div className="flex flex-wrap gap-1.5">
                {res.tags.map((g) => (
                  <button key={g} type="button" onClick={() => onSelect(`tag:${g}`)} className="btn rounded-full bg-surface-2 px-2.5 py-0.5 text-xs font-medium hover:bg-accent/20">
                    #{g}
                  </button>
                ))}
              </div>
            </Section>
          )}
          {ag.length > 0 && (
            <Section title="Agenda">
              <AgendaList items={ag} model={model} onSelect={onSelect} />
            </Section>
          )}
          <Section title="Sources">
            {res.sources.map((s) => (
              <SourceCard key={s.adapterId} s={s} model={model} />
            ))}
          </Section>
          {subs.length > 0 && (
            <Section title={t('Sous-sujets', 'Sub-topics')}>
              <div className="flex flex-col gap-1.5">
                {subs.map((s) => (
                  <button key={s.id} type="button" onClick={() => onSelect(s.id)} className={`${box} btn group flex items-center gap-2 px-3 py-2 text-left hover:border-accent/50 hover:text-accent`}>
                    <TopicChip icon={s.icon} color={hueCss(s)} size={20} />
                    <span className="text-sm font-semibold">{s.label}</span>
                    <span className="ml-auto flex items-center gap-1 text-xs text-muted">
                      {s.slug}
                      <Icon name="chevronRight" size={14} className="transition-transform duration-200 ease-out group-hover:translate-x-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-x-0" />
                    </span>
                  </button>
                ))}
              </div>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

function Neighbours({ ids, model, onSelect }: { ids: string[]; model: GraphModel; onSelect: (id: string) => void }) {
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {ids.flatMap((id) => model.byId[id] ?? []).map((n) => (
        <Pill key={n.id} node={n} onSelect={onSelect} />
      ))}
    </div>
  );
}

function AdapterPanel({ node, model, onSelect }: { node: SimNode; model: GraphModel; onSelect: (id: string) => void }) {
  const md = ameta(node.adId);
  return (
    <div>
      <Head kicker={t('source', 'source')} title={md.label} node={node} />
      {node.external ? badge('bg-warn/15 text-warn', t('externe · lecture, bloquée pour les sujets sensibles', 'external · read-only, blocked for sensitive topics')) : badge('bg-ok/15 text-ok', t('locale', 'local'))}
      <p className="mt-4 text-sm leading-relaxed text-muted">{md.desc}</p>
      <Section title={t(`Routée par ${node.count} sujet(s)`, `Routed by ${node.count} topic(s)`)}>
        <Neighbours ids={model.edges.filter((e) => e.kind === 'source' && e.to === node.id).map((e) => e.from)} model={model} onSelect={onSelect} />
      </Section>
    </div>
  );
}

function TagPanel({ node, model, onSelect }: { node: SimNode; model: GraphModel; onSelect: (id: string) => void }) {
  return (
    <div>
      <Head kicker={t('tag canonique', 'canonical tag')} title={node.label} />
      <p className="mt-4 text-sm leading-relaxed text-muted">{t('Projeté dans chaque plateforme connectée (frontmatter Obsidian, tags Paperless) et posé sur chaque note écrite sous ces sujets.', 'Projected onto every connected platform (Obsidian frontmatter, Paperless tags) and set on every note written under these topics.')}</p>
      <Section title={t(`Porté par ${node.count} sujet(s)`, `Carried by ${node.count} topic(s)`)}>
        <Neighbours ids={model.edges.filter((e) => e.kind === 'tag' && e.to === node.id).map((e) => e.from)} model={model} onSelect={onSelect} />
      </Section>
    </div>
  );
}

export function EmptyPanel({ agenda, agendaError, model, onSelect }: { agenda: AgendaView | null; agendaError?: string | null; model: GraphModel; onSelect: (id: string) => void }) {
  const groups: Array<[string, AgendaItem[]]> = agenda
    ? [
        [t('En retard', 'Overdue'), agenda.items.filter((i) => i.daysUntil < 0)],
        [t('Aujourd’hui', 'Today'), agenda.items.filter((i) => i.daysUntil === 0)],
        [t('À venir', 'Upcoming'), agenda.items.filter((i) => i.daysUntil > 0)],
      ]
    : [];
  return (
    <div>
      <h2 className="text-2xl font-semibold">{t('À suivre', 'Coming up')}</h2>
      {agendaError && <p role="alert" className="mt-3 text-sm">{t(`Agenda indisponible (${agendaError}).`, `Agenda unavailable (${agendaError}).`)}</p>}
      {!agenda && !agendaError && <Loading className="mt-3" label={t('Chargement de l’agenda…', 'Loading the agenda…')} />}
      {agenda && <p className={`${label} mt-2`}>Agenda · {t(`${agenda.horizonDays} prochains jours`, `next ${agenda.horizonDays} days`)}</p>}
      {groups.filter(([, v]) => v.length).map(([title, v]) => (
        <Section key={title} title={`${title} · ${v.length}`}>
          <AgendaList items={v} model={model} onSelect={onSelect} />
        </Section>
      ))}
      {agenda && agenda.items.length === 0 && <p className="mt-3 text-sm text-muted">{t('Rien de prévu.', 'Nothing planned.')}</p>}
      {agenda?.warnings.map((w) => (
        <p key={w} className="mt-3 flex items-center gap-1.5 text-xs text-muted"><Icon name="alert" size={12} className="text-warn" />{w}</p>
      ))}
      <p className="mt-6 border-t border-border pt-3 text-sm text-muted">
        {t('Cliquez sur un nœud pour l’ouvrir. Un sujet révèle sa persona, son routage, ses tags, ses sous-sujets et les fichiers de chaque source.', 'Click a node to open it. A topic reveals its persona, routing, tags, sub-topics and the files of each source.')}
      </p>
    </div>
  );
}

export function Panel({ model, selectedId, agenda, agendaError = null, onSelect }: { model: GraphModel; selectedId: string | null; agenda: AgendaView | null; agendaError?: string | null; onSelect: (id: string) => void }) {
  const node = selectedId ? model.byId[selectedId] : undefined;
  return (
    <div key={node?.id ?? 'empty'} className="pop-in">
      {!node ? (
        <EmptyPanel agenda={agenda} agendaError={agendaError} model={model} onSelect={onSelect} />
      ) : node.type === 'topic' ? (
        <TopicPanel key={node.id} node={node} model={model} agenda={agenda?.items ?? []} onSelect={onSelect} />
      ) : node.type === 'adapter' ? (
        <AdapterPanel node={node} model={model} onSelect={onSelect} />
      ) : (
        <TagPanel node={node} model={model} onSelect={onSelect} />
      )}
    </div>
  );
}
