import { useEffect, useState, type ReactNode } from 'react';
import { safeHttpUrl, useApi, type AgendaItem, type AgendaView } from '../api';
import { Icon, type IconName } from '../icons';
import { Loading } from '../Loading';
import { TopicChip, lookCss, type TopicLook } from '../topic';
import { Card, RollingNumber, Stagger, Title } from '../motion-kit';
import { LOCALE, t } from '../i18n';

const KIND: Record<AgendaItem['kind'], { label: string; icon: IconName; cls: string }> = {
  due: { label: t('échéance', 'due'), icon: 'calendarClock', cls: 'text-danger' },
  remind: { label: t('rappel', 'reminder'), icon: 'bell', cls: 'text-accent' },
  task: { label: t('tâche', 'task'), icon: 'listTodo', cls: 'text-muted' },
  review: { label: t('revue', 'review'), icon: 'eye', cls: 'text-accent-2' },
  milestone: { label: t('jalon', 'milestone'), icon: 'flag', cls: 'text-warn' },
  event: { label: t('rendez-vous', 'appointment'), icon: 'calendar', cls: 'text-accent' },
};

// Dates are calendar days (YYYY-MM-DD): do the arithmetic at noon UTC so no time zone or DST shifts the day.
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);
const fmt = (iso: string, o: Intl.DateTimeFormatOptions) => at(iso).toLocaleDateString(LOCALE, { timeZone: 'UTC', ...o });
export function addDays(iso: string, n: number): string {
  const d = at(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function relDays(n: number): string {
  if (n === 0) return t('aujourd’hui', 'today');
  if (n === 1) return t('demain', 'tomorrow');
  if (n === -1) return t('hier', 'yesterday');
  return n > 0 ? t(`dans ${n} jours`, `in ${n} days`) : t(`il y a ${-n} jours`, `${-n} days ago`);
}

export function groupByDay(items: AgendaItem[]): Array<[string, AgendaItem[]]> {
  const m = new Map<string, AgendaItem[]>();
  for (const it of [...items].sort((a, b) => (a.date + (a.time ?? '')).localeCompare(b.date + (b.time ?? '')))) {
    m.set(it.date, [...(m.get(it.date) ?? []), it]);
  }
  return [...m];
}

/** Where the "now" line goes in a day's timed items: before the first one still to come (their length when all are past). */
export function nowIndex(timed: AgendaItem[], hhmm: string): number {
  const i = timed.findIndex((t) => (t.time ?? '') > hhmm);
  return i < 0 ? timed.length : i;
}

const clock = () => new Date().toTimeString().slice(0, 5);
function useClock(): string {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    const id = setInterval(() => setNow(clock()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

const jump = (id: string) => document.getElementById(id)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
type Looks = AgendaView['topics'];
const lookOf = (topics: Looks, it: AgendaItem) => (it.domain[0] ? topics?.[it.domain[0]] : undefined);

/** Nearer means bigger: today and overdue rows are the loudest, the days after quieter. */
const SIZE = { lg: { chip: 30, text: 'text-base font-medium' }, md: { chip: 26, text: 'text-base' }, sm: { chip: 22, text: 'text-sm' } };

function Row({ item, topic, size, last, past, note, lead }: { item: AgendaItem; topic?: TopicLook; size: keyof typeof SIZE; last: boolean; past?: boolean; note?: string; lead?: ReactNode }) {
  const k = KIND[item.kind];
  const s = SIZE[size];
  const url = safeHttpUrl(item.uri); // only http(s) becomes a link; vault paths and javascript: stay text
  const color = lookCss(topic);
  return (
    <li className="flex gap-3">
      {lead}
      {/* The thread: each row's chip is a bead on one line down the list. */}
      <div className="flex flex-col items-center">
        <TopicChip icon={topic?.icon} color={color} size={s.chip} title={topic?.label} />
        {!last && <span aria-hidden className="my-1 w-px flex-1 bg-border" />}
      </div>
      <div className={`min-w-0 flex-1 ${last ? '' : 'pb-4'}`}>
        <p className={`${s.text} leading-snug ${past ? 'text-muted' : ''}`}>{item.text}</p>
        <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
          <span className={`inline-flex items-center gap-1 font-medium ${k.cls}`}>
            <Icon name={k.icon} size={12} />
            {k.label}
          </span>
          {topic && <span className="font-semibold" style={{ color }}>{topic.label}</span>}
          {note && <span className="font-medium text-danger">{note}</span>}
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" title={item.uri} className="inline-flex min-w-0 items-center gap-0.5 underline-offset-2 hover:underline">
              <span className="truncate">{item.uri}</span>
              <Icon name="arrowUpRight" size={11} />
            </a>
          ) : (
            <span className="min-w-0 truncate" title={item.uri}>{item.uri}</span>
          )}
        </p>
      </div>
    </li>
  );
}

function List({ items, topics, size, notes }: { items: AgendaItem[]; topics: Looks; size: keyof typeof SIZE; notes?: (it: AgendaItem) => string }) {
  return (
    <ol>
      {items.map((it, i) => (
        <Row key={`${it.uri}${i}`} item={it} topic={lookOf(topics, it)} size={size} last={i === items.length - 1} note={notes?.(it)} />
      ))}
    </ol>
  );
}

/** The days ahead at a glance: one cell per day, a dot per item in its topic's colour. */
function WeekStrip({ data, overdue }: { data: AgendaView; overdue: number }) {
  const byDay = new Map(groupByDay(data.items));
  const days = Array.from({ length: data.horizonDays + 1 }, (_, i) => addDays(data.today, i));
  return (
    <nav aria-label={t('Semaine', 'Week')} className="flex gap-2 overflow-x-auto pb-1">
      {overdue > 0 && (
        <button type="button" onClick={() => jump('agenda-overdue')} className="agenda-day agenda-day-late" aria-label={t(`${overdue} en retard`, `${overdue} overdue`)}>
          <Icon name="alert" size={16} />
          <span className="text-2xl font-light tabular-nums">{overdue}</span>
          <span className="text-[11px] font-medium uppercase tracking-wider">{t('retard', 'overdue')}</span>
        </button>
      )}
      {days.map((d, i) => {
        const its = byDay.get(d) ?? [];
        return (
          <button
            key={d}
            type="button"
            disabled={!its.length}
            onClick={() => jump(`agenda-${d}`)}
            aria-label={t(`${fmt(d, { weekday: 'long', day: 'numeric' })} : ${its.length} élément${its.length > 1 ? 's' : ''}`, `${fmt(d, { weekday: 'long', day: 'numeric' })}: ${its.length} item${its.length > 1 ? 's' : ''}`)}
            aria-current={i === 0 ? 'date' : undefined}
            className={`agenda-day ${i === 0 ? 'agenda-day-today' : ''}`}
          >
            <span className="text-[11px] font-medium uppercase tracking-wider opacity-80">{fmt(d, { weekday: 'short' }).replace('.', '')}</span>
            <span className="text-2xl font-light tabular-nums">{fmt(d, { day: 'numeric' })}</span>
            <span className="flex h-2 items-center gap-1">
              {its.slice(0, 4).map((it, j) => (
                <span key={j} className="size-1.5 rounded-full" style={{ background: lookCss(lookOf(data.topics, it)) }} />
              ))}
              {its.length > 4 && <span className="text-[10px] leading-none">+{its.length - 4}</span>}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function Today({ data, items }: { data: AgendaView; items: AgendaItem[] }) {
  const now = useClock();
  const allDay = items.filter((i) => !i.time);
  const timed = items.filter((i) => i.time);
  const cut = nowIndex(timed, now);
  return (
    <Card className="agenda-today p-6 md:p-8">
      <div id={`agenda-${data.today}`} className="flex scroll-mt-6 flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent">{t('Aujourd’hui', 'Today')}</p>
          <h2 className="mt-1 font-serif text-4xl first-letter:uppercase md:text-5xl">{fmt(data.today, { weekday: 'long', day: 'numeric', month: 'long' })}</h2>
        </div>
        <div className="text-right">
          <RollingNumber value={items.length} className="big-number" />
          <p className="text-xs text-muted">{t(`élément${items.length > 1 ? 's' : ''} aujourd’hui`, `item${items.length > 1 ? 's' : ''} today`)}</p>
        </div>
      </div>
      {!items.length && <p className="mt-6 font-serif text-2xl italic text-muted">{t('Journée libre.', 'Nothing planned today.')}</p>}
      {allDay.length > 0 && (
        <div className="mt-6">
          <p className="mb-3 text-xs font-medium uppercase tracking-wider text-muted">{t('Dans la journée', 'During the day')}</p>
          <List items={allDay} topics={data.topics} size="lg" />
        </div>
      )}
      {timed.length > 0 && (
        <ol className="mt-6">
          {timed.map((it, i) => (
            <TimedRow key={`${it.uri}${i}`} item={it} topic={lookOf(data.topics, it)} past={i < cut} last={i === timed.length - 1} now={i === cut ? now : undefined} />
          ))}
          {cut === timed.length && <NowLine now={now} />}
        </ol>
      )}
    </Card>
  );
}

function NowLine({ now }: { now: string }) {
  return (
    <li aria-label={t(`maintenant, ${now}`, `now, ${now}`)} className="flex items-center gap-3 py-2">
      <span className="w-12 text-right text-xs font-semibold tabular-nums text-accent">{now}</span>
      <span aria-hidden className="size-2 rounded-full bg-accent shadow-[0_0_0_4px_color-mix(in_oklab,var(--color-accent)_25%,transparent)]" />
      <span aria-hidden className="h-px flex-1 bg-accent/60" />
    </li>
  );
}

function TimedRow({ item, topic, past, last, now }: { item: AgendaItem; topic?: TopicLook; past: boolean; last: boolean; now?: string }) {
  return (
    <>
      {now && <NowLine now={now} />}
      <Row
        item={item} topic={topic} size="lg" last={last} past={past}
        lead={<time className={`w-12 shrink-0 pt-1 text-right text-sm tabular-nums ${past ? 'text-muted' : 'font-semibold'}`}>{item.time}</time>}
      />
    </>
  );
}

export function AgendaScreen() {
  const { data, error } = useApi<AgendaView>('/ui/api/agenda');
  const days = data ? groupByDay(data.items.filter((i) => i.daysUntil >= 0)) : [];
  const overdue = data ? groupByDay(data.items.filter((i) => i.daysUntil < 0)).flatMap(([, its]) => its) : [];
  const today = data ? (days.find(([d]) => d === data.today)?.[1] ?? []) : [];
  const tomorrow = data ? days.find(([d]) => d === addDays(data.today, 1)) : undefined;
  const later = data ? days.filter(([d]) => d > addDays(data.today, 1)) : [];
  return (
    <div className="space-y-6">
      <Title text={t('Votre', 'Your')} accent="agenda" />
      {error && <p role="alert">{t(`Agenda indisponible (${error}).`, `Agenda unavailable (${error}).`)}</p>}
      {!data && !error && <Loading />}
      {data && (
        <Stagger className="space-y-5">
          <Card className="p-3">
            <WeekStrip data={data} overdue={overdue.length} />
          </Card>
          {data.warnings.map((w) => (
            <Card key={w} className="p-4 text-sm">{w}</Card>
          ))}
          {overdue.length > 0 && (
            <Card className="agenda-late p-6">
              <h2 id="agenda-overdue" className="mb-4 flex scroll-mt-6 items-center gap-2 text-lg font-medium text-danger">
                <Icon name="alert" size={18} />
                {t('En retard', 'Overdue')}
                <span className="ml-1 rounded-full bg-danger/15 px-2 text-sm tabular-nums">{overdue.length}</span>
              </h2>
              <List items={overdue} topics={data.topics} size="lg" notes={(it) => `${relDays(it.daysUntil)} · ${fmt(it.date, { day: 'numeric', month: 'short' })}`} />
            </Card>
          )}
          <Today data={data} items={today} />
          {tomorrow && (
            <Card className="p-6">
              <h2 id={`agenda-${tomorrow[0]}`} className="mb-4 flex scroll-mt-6 items-baseline gap-3">
                <span className="font-serif text-3xl italic">{t('Demain', 'Tomorrow')}</span>
                <span className="text-sm text-muted first-letter:uppercase">{fmt(tomorrow[0], { weekday: 'long', day: 'numeric', month: 'long' })}</span>
              </h2>
              <List items={tomorrow[1]} topics={data.topics} size="md" />
            </Card>
          )}
          {later.length > 0 && (
            <Card className="p-6">
              <h2 className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-muted">{t('Les prochains jours', 'Coming days')}</h2>
              {later.map(([date, items]) => (
                <section key={date} id={`agenda-${date}`} aria-label={fmt(date, { weekday: 'long', day: 'numeric', month: 'long' })} className="grid scroll-mt-6 grid-cols-[4.5rem_1fr] gap-4 border-t border-border py-4 first-of-type:border-t-0">
                  <div className="text-center">
                    <p className="text-[11px] font-medium uppercase tracking-wider text-muted">{fmt(date, { weekday: 'short' }).replace('.', '')}</p>
                    <p className="text-3xl font-light tabular-nums">{fmt(date, { day: 'numeric' })}</p>
                    <p className="text-[11px] text-muted">{relDays(items[0]!.daysUntil)}</p>
                  </div>
                  <List items={items} topics={data.topics} size="sm" />
                </section>
              ))}
            </Card>
          )}
          {data.items.length === 0 && <Card className="p-6 text-muted">{t(`Rien de prévu sur ${data.horizonDays} jours.`, `Nothing planned over ${data.horizonDays} days.`)}</Card>}
        </Stagger>
      )}
    </div>
  );
}
