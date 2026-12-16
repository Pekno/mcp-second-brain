import { safeHttpUrl, useApi, type AgendaItem, type AgendaView } from '../api';
import { Card, RollingNumber, Stagger, Title } from '../motion-kit';

const KIND: Record<AgendaItem['kind'], { label: string; cls: string }> = {
  due: { label: 'échéance', cls: 'bg-peach-300 text-forest-950' },
  remind: { label: 'rappel', cls: 'bg-mint-300 text-forest-950' },
  task: { label: 'tâche', cls: 'bg-mint-100 text-forest-900' },
  review: { label: 'revue', cls: 'bg-forest-900 text-mint-100' },
  milestone: { label: 'jalon', cls: 'bg-peach-100 text-forest-900' },
};

const fmtDay = (d: string) =>
  new Date(`${d}T00:00:00`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });

export function groupByDay(items: AgendaItem[]): Array<[string, AgendaItem[]]> {
  const m = new Map<string, AgendaItem[]>();
  for (const it of [...items].sort((a, b) => (a.date + (a.time ?? '')).localeCompare(b.date + (b.time ?? '')))) {
    m.set(it.date, [...(m.get(it.date) ?? []), it]);
  }
  return [...m];
}

function Row({ item }: { item: AgendaItem }) {
  const k = KIND[item.kind];
  const url = safeHttpUrl(item.uri); // only http(s) becomes a link; vault paths and javascript: stay text
  return (
    <li className="flex items-start gap-3 py-2.5">
      <span className={`mt-0.5 shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${k.cls}`}>{k.label}</span>
      <div className="min-w-0">
        <p className="font-medium">
          {item.time && <span className="mr-2 font-light text-forest-700">{item.time}</span>}
          {item.title}
        </p>
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer" className="text-sm break-all text-forest-700 underline">
            {item.uri}
          </a>
        ) : (
          <p className="text-sm break-all text-forest-700/80">{item.uri}</p>
        )}
      </div>
    </li>
  );
}

export function AgendaScreen() {
  const { data, error } = useApi<AgendaView>('/ui/api/agenda');
  const days = data ? groupByDay(data.items) : [];
  const overdue = data ? data.items.filter((i) => i.daysUntil < 0).length : 0;
  return (
    <div className="space-y-6">
      <Title text="Votre" accent="agenda" />
      {error && <p role="alert">Agenda indisponible ({error}).</p>}
      {!data && !error && <p className="text-forest-700">Chargement…</p>}
      {data && (
        <Stagger className="space-y-5">
          <div className="grid gap-5 sm:grid-cols-2">
            <Card className="p-6">
              <p className="text-sm text-forest-700">Éléments à venir</p>
              <RollingNumber value={data.items.length} className="big-number" />
            </Card>
            <Card className="bg-peach-100 p-6">
              <p className="text-sm text-forest-700">En retard</p>
              <RollingNumber value={overdue} className="big-number" />
            </Card>
          </div>
          {data.warnings.map((w) => (
            <Card key={w} className="p-4 text-sm">{w}</Card>
          ))}
          {days.length === 0 && <Card className="p-6">Rien de prévu sur {data.horizonDays} jours.</Card>}
          {days.map(([date, items]) => (
            <Card key={date} className="p-6">
              <h2 className="text-lg first-letter:uppercase">
                {fmtDay(date)}
                {date === data.today && <span className="ml-3 font-serif text-xl italic text-forest-700">aujourd’hui</span>}
              </h2>
              <ul className="mt-2 divide-y divide-forest-900/10">
                {items.map((it, i) => (
                  <Row key={`${it.uri}${i}`} item={it} />
                ))}
              </ul>
            </Card>
          ))}
        </Stagger>
      )}
    </div>
  );
}
