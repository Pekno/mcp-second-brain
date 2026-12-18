import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { action } from './api';
import { Confirm } from './runner-kit';
import { P, eur, parseNum, plainNum, readJson, today, type PfAccount, type PfInstrument, type PfPosition, type PfTx } from './portfolio-kit';

const input = 'w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm';
const btn = 'btn rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg hover:brightness-110 disabled:opacity-50';
const ghost = 'btn rounded-full border border-border px-4 py-1.5 text-sm hover:border-accent hover:text-accent disabled:opacity-50';

export function Field({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={`block space-y-1 text-xs text-muted ${className}`}>
      <span>{label}</span>
      {children}
    </label>
  );
}

/** Runs a write through action(); keeps the runner's own error for display. */
function useWrite(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (path: string, body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await action(path, body);
      onDone();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

const Err = ({ message }: { message: string | null }) => (message ? <p role="alert" className="text-sm break-words text-danger">{message}</p> : null);

// ---------------------------------------------------------------- accounts
export function AccountForm({ editing, onDone, onCancel }: { editing: PfAccount | null; onDone: () => void; onCancel: () => void }) {
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState('');
  const [currency, setCurrency] = useState('EUR');
  const [managed, setManaged] = useState(false);
  const w = useWrite(onDone);
  useEffect(() => {
    if (!editing) return;
    setId(editing.id);
    setCurrency(editing.currency || 'EUR');
    setLabel(editing.label);
    setKind(editing.kind);
    setManaged(editing.managed);
    w.setError(null);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!id.trim() || !label.trim()) return w.setError('Identifiant et libellé requis.');
    if (await w.run(`${P}/account`, { id: id.trim(), label: label.trim(), kind: kind.trim(), currency: currency.trim().toUpperCase() || 'EUR', managed })) {
      setId('');
      setLabel('');
      setKind('');
      setCurrency('EUR');
      setManaged(false);
      onCancel();
    }
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Compte">
      <h3 className="font-medium">{editing ? `Modifier le compte ${editing.label}` : 'Ajouter ou modifier un compte'}</h3>
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Identifiant"><input className={`${input} font-mono`} value={id} readOnly={!!editing} onChange={(e) => setId(e.target.value)} placeholder="per-insurer" /></Field>
        <Field label="Libellé"><input className={input} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Insurer Retirement PER" /></Field>
        <Field label="Type"><input className={input} value={kind} onChange={(e) => setKind(e.target.value)} placeholder="pea, cto, av, per…" /></Field>
        <Field label="Devise"><input className={input} value={currency} maxLength={8} onChange={(e) => setCurrency(e.target.value)} /></Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={managed} onChange={(e) => setManaged(e.target.checked)} />
        Gestion pilotée (l’audit ne proposera pas d’arbitrages ligne par ligne que vous ne pouvez pas exécuter)
      </label>
      <Err message={w.error} />
      <div className="flex gap-2">
        <button type="submit" disabled={w.busy} className={btn}>Enregistrer le compte</button>
        {editing && <button type="button" onClick={onCancel} className={ghost}>Annuler</button>}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- transactions
export function TxForm({ instruments, accounts, editing, onDone, onCancel }: { instruments: PfInstrument[]; accounts: PfAccount[]; editing: PfTx | null; onDone: () => void; onCancel: () => void }) {
  const [at, setAt] = useState(today());
  const [ticker, setTicker] = useState('');
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [quantity, setQuantity] = useState('');
  const [price, setPrice] = useState('');
  const [fees, setFees] = useState('');
  const [note, setNote] = useState('');
  const [internal, setInternal] = useState(false);
  const [hint, setHint] = useState('');
  const [pending, setPending] = useState<Record<string, unknown> | null>(null);
  const auto = useRef('');
  const w = useWrite(onDone);
  const num = plainNum;

  useEffect(() => {
    if (!editing) return;
    setAt(editing.at);
    setTicker(editing.ticker);
    setSide(editing.side);
    setQuantity(num(editing.quantity));
    setPrice(num(editing.unitPrice));
    setFees(editing.fees ? num(editing.fees) : '');
    setNote(editing.note);
    setInternal(editing.internal === true);
    w.setError(null);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  // Unit-price default: that day's close. A hand-typed price is never overwritten.
  useEffect(() => {
    if (editing || !ticker || !/^\d{4}-\d{2}-\d{2}$/.test(at)) return;
    let live = true;
    readJson<{ price?: number; asOf?: string; source?: string }>(`${P}/price?ticker=${encodeURIComponent(ticker)}&date=${at}`).then(
      (r) => {
        if (!live || typeof r.price !== 'number') return;
        setPrice((cur) => {
          if (cur && cur !== auto.current) return cur;
          auto.current = num(r.price!);
          return auto.current;
        });
        setHint(`clôture du ${r.asOf ?? at}${r.source === 'snapshot' ? ' · relevé local' : ''}`);
      },
      () => live && setHint(''),
    );
    return () => {
      live = false;
    };
  }, [ticker, at, editing]);

  const reset = () => {
    setQuantity('');
    setPrice('');
    setFees('');
    setNote('');
    setInternal(false);
    setHint('');
    auto.current = '';
    onCancel();
  };
  const send = async (body: Record<string, unknown>) => {
    setPending(null);
    if (await w.run(editing ? `${P}/tx/${editing.id}` : `${P}/tx`, body)) reset();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = parseNum(quantity);
    const p = parseNum(price);
    const f = fees.trim() ? parseNum(fees) : 0;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) return w.setError('Date invalide.');
    if (!ticker) return w.setError('Choisissez un instrument.');
    if (q === null || q <= 0) return w.setError('Quantité invalide (nombre positif).');
    if (p === null || p < 0) return w.setError('Prix unitaire invalide.');
    if (f === null || f < 0) return w.setError('Frais invalides.');
    const body = { at, ticker, side, quantity: q, unitPrice: p, fees: f, note, internal };
    w.setError(null);
    if (editing) setPending(body); // editing the ledger needs an explicit yes (invariant #4)
    else void send(body);
  };

  const opt = (i: PfInstrument) => <option key={i.ticker} value={i.ticker}>{i.ticker} — {i.name}</option>;
  const loose = instruments.filter((i) => !accounts.some((a) => a.id === (i.account ?? '')));
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Transaction">
      <h3 className="font-medium">{editing ? `Modifier la transaction n° ${editing.id}` : 'Enregistrer une transaction'}</h3>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Date"><input type="date" className={input} value={at} onChange={(e) => setAt(e.target.value)} /></Field>
        <Field label="Instrument">
          <select className={input} value={ticker} onChange={(e) => setTicker(e.target.value)}>
            <option value="">— choisir —</option>
            {accounts.map((a) => {
              const lines = instruments.filter((i) => (i.account ?? '') === a.id);
              return lines.length ? <optgroup key={a.id} label={a.label}>{lines.map(opt)}</optgroup> : null;
            })}
            {loose.length > 0 && <optgroup label="Sans compte">{loose.map(opt)}</optgroup>}
          </select>
        </Field>
        <Field label="Sens">
          <select className={input} value={side} onChange={(e) => setSide(e.target.value as 'buy' | 'sell')}>
            <option value="buy">Achat</option>
            <option value="sell">Vente</option>
          </select>
        </Field>
        <Field label="Quantité"><input inputMode="decimal" className={input} value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="10" /></Field>
        <div>
          <Field label="Prix unitaire (€)"><input inputMode="decimal" className={input} value={price} onChange={(e) => setPrice(e.target.value)} placeholder="auto" /></Field>
          {hint && <span className="text-[11px] text-muted">{hint}</span>}
        </div>
        <Field label="Frais (€)"><input inputMode="decimal" className={input} value={fees} onChange={(e) => setFees(e.target.value)} placeholder="0" /></Field>
      </div>
      <Field label="Note (facultatif)"><input className={input} value={note} onChange={(e) => setNote(e.target.value)} placeholder="ex : renforcement mensuel" /></Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />
        Opération interne (frais de gestion, coupon réinvesti, arbitrage) : ne compte pas dans le versé net
      </label>
      <Err message={w.error} />
      <div className="flex gap-2">
        <button type="submit" disabled={w.busy} className={btn}>{editing ? 'Enregistrer la modification' : 'Ajouter la transaction'}</button>
        {editing && <button type="button" onClick={reset} className={ghost}>Annuler la modification</button>}
      </div>
      {pending && editing && (
        <Confirm title={`Modifier la transaction n° ${editing.id} ?`} confirmLabel="Modifier" onCancel={() => setPending(null)} onConfirm={() => void send(pending)}>
          Cette ligne du registre sera réécrite ({editing.at} {editing.ticker}, {editing.side === 'buy' ? 'achat' : 'vente'}) : quantités, PRU, investi et historique de valeur seront recalculés.
          Nouveau montant : {pending.side === 'buy' ? 'achat' : 'vente'} de {eur(Number(pending.quantity) * Number(pending.unitPrice) + Number(pending.fees))} (quantité × prix unitaire + {eur(Number(pending.fees))} de frais).
        </Confirm>
      )}
    </form>
  );
}

// ---------------------------------------------------------------- instruments
interface Match {
  symbol: string;
  name: string;
  exchange: string;
  type: string;
}

export function InstrumentForm({ instruments, accounts, positions, editing, onDone, onCancel }: { instruments: PfInstrument[]; accounts: PfAccount[]; positions: PfPosition[]; editing: string | null; onDone: () => void; onCancel: () => void }) {
  const [isin, setIsin] = useState('');
  const [matches, setMatches] = useState<Match[]>([]);
  const [chosen, setChosen] = useState(0);
  const [account, setAccount] = useState('');
  const [bucket, setBucket] = useState('');
  const [role, setRole] = useState('');
  const [watch, setWatch] = useState(false);
  const [ticker, setTicker] = useState('');
  const [yahoo, setYahoo] = useState('');
  const [name, setName] = useState('');
  const [thesis, setThesis] = useState('');
  const [entry, setEntry] = useState('');
  const [reviewBy, setReviewBy] = useState('');
  const [looking, setLooking] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const w = useWrite(onDone);

  useEffect(() => {
    if (!editing) return;
    const i = instruments.find((x) => x.ticker === editing);
    const n = positions.find((x) => x.ticker === editing)?.watch_note;
    if (!i) return;
    setIsin(i.isin);
    setAccount(i.account ?? '');
    setBucket(i.bucket);
    setRole(i.role);
    setWatch(i.watch === 1);
    setTicker(i.ticker);
    setYahoo(i.yahooSymbol);
    setName(i.name);
    setThesis(n?.thesis ?? '');
    setEntry(n?.entry_condition ?? '');
    setReviewBy(n?.review_by ?? '');
    setManualOpen(true);
    w.setError(null);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const lookup = async () => {
    setLooking(true);
    w.setError(null);
    try {
      const r = await readJson<{ results: Match[] }>(`${P}/lookup?isin=${encodeURIComponent(isin.trim())}`);
      setMatches(r.results);
      setChosen(0);
      const m = r.results[0];
      if (m) {
        setTicker(m.symbol.split('.')[0] ?? m.symbol);
        setYahoo(m.symbol);
        setName(m.name || m.symbol);
      }
    } catch (e) {
      setMatches([]);
      w.setError((e as Error).message);
      setManualOpen(true);
    } finally {
      setLooking(false);
    }
  };
  const pick = (i: number) => {
    setChosen(i);
    const m = matches[i];
    if (!m) return;
    setTicker(m.symbol.split('.')[0] ?? m.symbol);
    setYahoo(m.symbol);
    setName(m.name || m.symbol);
  };

  const clear = () => {
    for (const s of [setIsin, setBucket, setRole, setTicker, setYahoo, setName, setThesis, setEntry, setReviewBy, setAccount]) s('');
    setWatch(false);
    setMatches([]);
    setManualOpen(false);
    onCancel();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = ticker.trim();
    if (!t) return w.setError('Cherchez d’abord l’ISIN (ou ouvrez la saisie manuelle).');
    // A blank TEXT field means "leave as is" (the runner keeps stored values for omitted keys);
    // account and watch are always sent: their empty/false is an explicit choice.
    const body: Record<string, unknown> = { ticker: t, yahooSymbol: yahoo.trim(), name: name.trim(), isin: isin.trim().toUpperCase(), bucket, role, watch, account };
    for (const k of ['yahooSymbol', 'name', 'isin', 'bucket', 'role']) if (!body[k]) delete body[k];
    const prev = positions.find((p) => p.ticker === t.toUpperCase())?.watch_note;
    if (watch && (thesis || entry || reviewBy || prev)) {
      // The runner replaces the note wholesale: carry over what this form does not edit.
      body.watchNote = {
        introduced: prev?.introduced || today(),
        introPrice: prev?.intro_price ?? null,
        thesis,
        entryCondition: entry,
        reviewBy,
        status: prev?.status ?? 'watching',
        log: prev?.log ?? [],
        confidence: prev?.confidence ?? '',
      };
    }
    if (await w.run(`${P}/instrument`, body)) clear();
  };

  const buckets = [...new Set(instruments.map((i) => i.bucket).filter(Boolean))];
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Instrument">
      <h3 className="font-medium">{editing ? `Modifier l’instrument ${editing}` : 'Ajouter ou modifier un instrument'}</h3>
      {editing && <p className="text-xs text-muted">Les champs laissés vides gardent leur valeur actuelle.</p>}
      <div className="flex items-end gap-2">
        <Field label="ISIN" className="flex-1"><input className={`${input} font-mono`} value={isin} onChange={(e) => setIsin(e.target.value)} placeholder="FR0011871128" /></Field>
        <button type="button" onClick={() => void lookup()} disabled={looking || !isin.trim()} className={ghost}>{looking ? 'Recherche…' : 'Chercher'}</button>
      </div>
      {matches.length > 0 && (
        <div className="space-y-2 rounded-lg border border-border bg-surface-2 p-3 text-sm">
          {matches.length > 1 && (
            <Field label="Cotation (Paris d’abord)">
              <select className={input} value={chosen} onChange={(e) => pick(Number(e.target.value))}>
                {matches.map((m, i) => <option key={m.symbol} value={i}>{m.symbol} · {m.name} · {m.exchange}</option>)}
              </select>
            </Field>
          )}
          <p><span className="font-medium">{matches[chosen]?.name || matches[chosen]?.symbol}</span> <span className="font-mono text-xs text-muted">{matches[chosen]?.symbol} · {matches[chosen]?.exchange}</span></p>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Compte">
          <select className={input} value={account} onChange={(e) => setAccount(e.target.value)}>
            <option value="">— non affecté —</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </Field>
        <Field label="Groupe (facultatif)">
          <input className={input} list="pf-buckets" value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="US, Europe, Tech…" />
          <datalist id="pf-buckets">{buckets.map((b) => <option key={b} value={b} />)}</datalist>
        </Field>
        <Field label="Rôle (facultatif)"><input className={input} value={role} onChange={(e) => setRole(e.target.value)} placeholder="cœur, satellite…" /></Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={watch} onChange={(e) => setWatch(e.target.checked)} />
        Liste de suivi uniquement (une « piste » : jamais détenue, toujours auditée)
      </label>
      {watch && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Thèse"><input className={input} value={thesis} onChange={(e) => setThesis(e.target.value)} /></Field>
          <Field label="Condition d’entrée"><input className={input} value={entry} onChange={(e) => setEntry(e.target.value)} /></Field>
          <Field label="L’audit tranche avant le"><input type="date" className={input} value={reviewBy} onChange={(e) => setReviewBy(e.target.value)} /></Field>
        </div>
      )}
      <details open={manualOpen} onToggle={(e) => setManualOpen((e.currentTarget as HTMLDetailsElement).open)} className="text-sm">
        <summary className="cursor-pointer text-muted hover:text-fg">Saisie manuelle (si la recherche est indisponible)</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label="Ticker"><input className={input} value={ticker} onChange={(e) => setTicker(e.target.value)} placeholder="PSP5" /></Field>
          <Field label="Symbole Yahoo"><input className={input} value={yahoo} onChange={(e) => setYahoo(e.target.value)} placeholder="PSP5.PA" /></Field>
          <Field label="Nom" className="sm:col-span-2"><input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Amundi PEA S&P 500 UCITS ETF Acc" /></Field>
        </div>
      </details>
      <Err message={w.error} />
      <div className="flex gap-2">
        <button type="submit" disabled={w.busy} className={btn}>Enregistrer l’instrument</button>
        {editing && <button type="button" onClick={clear} className={ghost}>Annuler</button>}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- settings
export function SettingsForm({ settings, onDone }: { settings: { profile: unknown; reddit_subs: unknown; news_rss: unknown }; onDone: () => void }) {
  const [text, setText] = useState(() => JSON.stringify(settings, null, 2));
  const [saved, setSaved] = useState(false);
  const w = useWrite(() => {
    setSaved(true);
    onDone();
  });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    try {
      JSON.parse(text);
    } catch {
      return w.setError('Le JSON est invalide.');
    }
    await w.run(`${P}/settings`, { settings: text });
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Réglages">
      <p className="text-sm text-muted">Lu par l’audit quotidien : <code>profile</code> (objectif, stratégie, allocation…), <code>reddit_subs</code>, <code>news_rss</code>.</p>
      <textarea aria-label="Réglages (JSON)" className={`${input} h-64 font-mono text-xs`} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
      <Err message={w.error} />
      {saved && !w.error && <p role="status" className="text-sm text-ok">Réglages enregistrés.</p>}
      <button type="submit" disabled={w.busy} className={btn}>Enregistrer les réglages</button>
    </form>
  );
}
