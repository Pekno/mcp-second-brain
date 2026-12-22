import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { action } from './api';
import { t } from './i18n';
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
    if (!id.trim() || !label.trim()) return w.setError(t('Identifiant et libellé requis.', 'ID and label required.'));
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
    <form onSubmit={submit} className="space-y-3" aria-label={t('Compte', 'Account')}>
      <h3 className="font-medium">{editing ? t(`Modifier le compte ${editing.label}`, `Edit account ${editing.label}`) : t('Ajouter ou modifier un compte', 'Add or edit an account')}</h3>
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label={t('Identifiant', 'ID')}><input className={`${input} font-mono`} value={id} readOnly={!!editing} onChange={(e) => setId(e.target.value)} placeholder="per-insurer" /></Field>
        <Field label={t('Libellé', 'Label')}><input className={input} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Insurer Retirement PER" /></Field>
        <Field label={t('Type', 'Type')}><input className={input} value={kind} onChange={(e) => setKind(e.target.value)} placeholder="pea, cto, av, per…" /></Field>
        <Field label={t('Devise', 'Currency')}><input className={input} value={currency} maxLength={8} onChange={(e) => setCurrency(e.target.value)} /></Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={managed} onChange={(e) => setManaged(e.target.checked)} />
        {t('Gestion pilotée (l’audit ne proposera pas d’arbitrages ligne par ligne que vous ne pouvez pas exécuter)', 'Managed account (the audit will not suggest position-by-position trades you cannot execute)')}
      </label>
      <Err message={w.error} />
      <div className="flex gap-2">
        <button type="submit" disabled={w.busy} className={btn}>{t('Enregistrer le compte', 'Save account')}</button>
        {editing && <button type="button" onClick={onCancel} className={ghost}>{t('Annuler', 'Cancel')}</button>}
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
        setHint(t(`clôture du ${r.asOf ?? at}${r.source === 'snapshot' ? ' · relevé local' : ''}`, `close on ${r.asOf ?? at}${r.source === 'snapshot' ? ' · local reading' : ''}`));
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
    if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) return w.setError(t('Date invalide.', 'Invalid date.'));
    if (!ticker) return w.setError(t('Choisissez un instrument.', 'Choose an instrument.'));
    if (q === null || q <= 0) return w.setError(t('Quantité invalide (nombre positif).', 'Invalid quantity (positive number).'));
    if (p === null || p < 0) return w.setError(t('Prix unitaire invalide.', 'Invalid unit price.'));
    if (f === null || f < 0) return w.setError(t('Frais invalides.', 'Invalid fees.'));
    const body = { at, ticker, side, quantity: q, unitPrice: p, fees: f, note, internal };
    w.setError(null);
    if (editing) setPending(body); // editing the ledger needs an explicit yes (invariant #4)
    else void send(body);
  };

  const opt = (i: PfInstrument) => <option key={i.ticker} value={i.ticker}>{i.ticker} — {i.name}</option>;
  const loose = instruments.filter((i) => !accounts.some((a) => a.id === (i.account ?? '')));
  return (
    <form onSubmit={submit} className="space-y-3" aria-label={t('Transaction', 'Transaction')}>
      <h3 className="font-medium">{editing ? t(`Modifier la transaction n° ${editing.id}`, `Edit transaction #${editing.id}`) : t('Enregistrer une transaction', 'Record a transaction')}</h3>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t('Date', 'Date')}><input type="date" className={input} value={at} onChange={(e) => setAt(e.target.value)} /></Field>
        <Field label={t('Instrument', 'Instrument')}>
          <select className={input} value={ticker} onChange={(e) => setTicker(e.target.value)}>
            <option value="">{t('— choisir —', '— choose —')}</option>
            {accounts.map((a) => {
              const lines = instruments.filter((i) => (i.account ?? '') === a.id);
              return lines.length ? <optgroup key={a.id} label={a.label}>{lines.map(opt)}</optgroup> : null;
            })}
            {loose.length > 0 && <optgroup label={t('Sans compte', 'No account')}>{loose.map(opt)}</optgroup>}
          </select>
        </Field>
        <Field label={t('Sens', 'Side')}>
          <select className={input} value={side} onChange={(e) => setSide(e.target.value as 'buy' | 'sell')}>
            <option value="buy">{t('Achat', 'Buy')}</option>
            <option value="sell">{t('Vente', 'Sell')}</option>
          </select>
        </Field>
        <Field label={t('Quantité', 'Quantity')}><input inputMode="decimal" className={input} value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="10" /></Field>
        <div>
          <Field label={t('Prix unitaire (€)', 'Unit price (€)')}><input inputMode="decimal" className={input} value={price} onChange={(e) => setPrice(e.target.value)} placeholder={t('auto', 'auto')} /></Field>
          {hint && <span className="text-[11px] text-muted">{hint}</span>}
        </div>
        <Field label={t('Frais (€)', 'Fees (€)')}><input inputMode="decimal" className={input} value={fees} onChange={(e) => setFees(e.target.value)} placeholder="0" /></Field>
      </div>
      <Field label={t('Note (facultatif)', 'Note (optional)')}><input className={input} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('ex : renforcement mensuel', 'e.g. monthly top-up')} /></Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />
        {t('Opération interne (frais de gestion, coupon réinvesti, arbitrage) : ne compte pas dans le versé net', 'Internal operation (management fee, reinvested coupon, switch): does not count in net contributions')}
      </label>
      <Err message={w.error} />
      <div className="flex gap-2">
        <button type="submit" disabled={w.busy} className={btn}>{editing ? t('Enregistrer la modification', 'Save changes') : t('Ajouter la transaction', 'Add transaction')}</button>
        {editing && <button type="button" onClick={reset} className={ghost}>{t('Annuler la modification', 'Cancel edit')}</button>}
      </div>
      {pending && editing && (
        <Confirm title={t(`Modifier la transaction n° ${editing.id} ?`, `Edit transaction #${editing.id}?`)} confirmLabel={t('Modifier', 'Edit')} onCancel={() => setPending(null)} onConfirm={() => void send(pending)}>
          {t(`Cette ligne du registre sera réécrite (${editing.at} ${editing.ticker}, ${editing.side === 'buy' ? 'achat' : 'vente'}) : quantités, PRU, investi et historique de valeur seront recalculés.`, `This ledger row will be rewritten (${editing.at} ${editing.ticker}, ${editing.side === 'buy' ? 'buy' : 'sell'}): quantities, avg. cost, invested and value history will be recalculated.`)}
          {' '}
          {t(`Nouveau montant : ${pending.side === 'buy' ? 'achat' : 'vente'} de ${eur(Number(pending.quantity) * Number(pending.unitPrice) + Number(pending.fees))} (quantité × prix unitaire + ${eur(Number(pending.fees))} de frais).`, `New amount: ${pending.side === 'buy' ? 'buy' : 'sell'} of ${eur(Number(pending.quantity) * Number(pending.unitPrice) + Number(pending.fees))} (quantity × unit price + ${eur(Number(pending.fees))} fees).`)}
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
    const tk = ticker.trim();
    if (!tk) return w.setError(t('Cherchez d’abord l’ISIN (ou ouvrez la saisie manuelle).', 'Look up the ISIN first (or open manual entry).'));
    // A blank TEXT field means "leave as is" (the runner keeps stored values for omitted keys);
    // account and watch are always sent: their empty/false is an explicit choice.
    const body: Record<string, unknown> = { ticker: tk, yahooSymbol: yahoo.trim(), name: name.trim(), isin: isin.trim().toUpperCase(), bucket, role, watch, account };
    for (const k of ['yahooSymbol', 'name', 'isin', 'bucket', 'role']) if (!body[k]) delete body[k];
    const prev = positions.find((p) => p.ticker === tk.toUpperCase())?.watch_note;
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
    <form onSubmit={submit} className="space-y-3" aria-label={t('Instrument', 'Instrument')}>
      <h3 className="font-medium">{editing ? t(`Modifier l’instrument ${editing}`, `Edit instrument ${editing}`) : t('Ajouter ou modifier un instrument', 'Add or edit an instrument')}</h3>
      {editing && <p className="text-xs text-muted">{t('Les champs laissés vides gardent leur valeur actuelle.', 'Empty fields keep their current value.')}</p>}
      <div className="flex items-end gap-2">
        <Field label="ISIN" className="flex-1"><input className={`${input} font-mono`} value={isin} onChange={(e) => setIsin(e.target.value)} placeholder="FR0011871128" /></Field>
        <button type="button" onClick={() => void lookup()} disabled={looking || !isin.trim()} className={ghost}>{looking ? t('Recherche…', 'Searching…') : t('Chercher', 'Search')}</button>
      </div>
      {matches.length > 0 && (
        <div className="space-y-2 rounded-lg border border-border bg-surface-2 p-3 text-sm">
          {matches.length > 1 && (
            <Field label={t('Cotation (Paris d’abord)', 'Listing (Paris first)')}>
              <select className={input} value={chosen} onChange={(e) => pick(Number(e.target.value))}>
                {matches.map((m, i) => <option key={m.symbol} value={i}>{m.symbol} · {m.name} · {m.exchange}</option>)}
              </select>
            </Field>
          )}
          <p><span className="font-medium">{matches[chosen]?.name || matches[chosen]?.symbol}</span> <span className="font-mono text-xs text-muted">{matches[chosen]?.symbol} · {matches[chosen]?.exchange}</span></p>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t('Compte', 'Account')}>
          <select className={input} value={account} onChange={(e) => setAccount(e.target.value)}>
            <option value="">{t('— non affecté —', '— unassigned —')}</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </Field>
        <Field label={t('Groupe (facultatif)', 'Group (optional)')}>
          <input className={input} list="pf-buckets" value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder={t('US, Europe, Tech…', 'US, Europe, Tech…')} />
          <datalist id="pf-buckets">{buckets.map((b) => <option key={b} value={b} />)}</datalist>
        </Field>
        <Field label={t('Rôle (facultatif)', 'Role (optional)')}><input className={input} value={role} onChange={(e) => setRole(e.target.value)} placeholder={t('cœur, satellite…', 'core, satellite…')} /></Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={watch} onChange={(e) => setWatch(e.target.checked)} />
        {t('Liste de suivi uniquement (une « piste » : jamais détenue, toujours auditée)', 'Watchlist only (a “lead”: never held, always audited)')}
      </label>
      {watch && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t('Thèse', 'Thesis')}><input className={input} value={thesis} onChange={(e) => setThesis(e.target.value)} /></Field>
          <Field label={t('Condition d’entrée', 'Entry condition')}><input className={input} value={entry} onChange={(e) => setEntry(e.target.value)} /></Field>
          <Field label={t('L’audit tranche avant le', 'The audit decides by')}><input type="date" className={input} value={reviewBy} onChange={(e) => setReviewBy(e.target.value)} /></Field>
        </div>
      )}
      <details open={manualOpen} onToggle={(e) => setManualOpen((e.currentTarget as HTMLDetailsElement).open)} className="text-sm">
        <summary className="cursor-pointer text-muted hover:text-fg">{t('Saisie manuelle (si la recherche est indisponible)', 'Manual entry (if search is unavailable)')}</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label="Ticker"><input className={input} value={ticker} onChange={(e) => setTicker(e.target.value)} placeholder="PSP5" /></Field>
          <Field label={t('Symbole Yahoo', 'Yahoo symbol')}><input className={input} value={yahoo} onChange={(e) => setYahoo(e.target.value)} placeholder="PSP5.PA" /></Field>
          <Field label={t('Nom', 'Name')} className="sm:col-span-2"><input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Amundi PEA S&P 500 UCITS ETF Acc" /></Field>
        </div>
      </details>
      <Err message={w.error} />
      <div className="flex gap-2">
        <button type="submit" disabled={w.busy} className={btn}>{t('Enregistrer l’instrument', 'Save instrument')}</button>
        {editing && <button type="button" onClick={clear} className={ghost}>{t('Annuler', 'Cancel')}</button>}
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
      return w.setError(t('Le JSON est invalide.', 'The JSON is invalid.'));
    }
    await w.run(`${P}/settings`, { settings: text });
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label={t('Réglages', 'Settings')}>
      <p className="text-sm text-muted">{t('Lu par l’audit quotidien', 'Read by the daily audit')} : <code>profile</code> ({t('objectif, stratégie, allocation…', 'goal, strategy, allocation…')}), <code>reddit_subs</code>, <code>news_rss</code>.</p>
      <textarea aria-label={t('Réglages (JSON)', 'Settings (JSON)')} className={`${input} h-64 font-mono text-xs`} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
      <Err message={w.error} />
      {saved && !w.error && <p role="status" className="text-sm text-ok">{t('Réglages enregistrés.', 'Settings saved.')}</p>}
      <button type="submit" disabled={w.busy} className={btn}>{t('Enregistrer les réglages', 'Save settings')}</button>
    </form>
  );
}
