import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type { RunnerStatus } from './api';
import { LOCALE, t } from './i18n';
import { Icon, type IconName } from './icons';

// Formatting and small widgets shared by the Status and Jobs screens.
export const nf = new Intl.NumberFormat(LOCALE);
export const usd = (n: number) => `$${n.toFixed(2)}`;
export const tokensText = (n: number) => (n >= 1_000_000 ? `${(n / 1e6).toFixed(1)} M` : n >= 10_000 ? `${Math.round(n / 1000)} k` : nf.format(n));
export const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
export const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

export type Tone = 'ok' | 'warn' | 'danger' | 'idle';
const DOT: Record<Tone, string> = { ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', idle: 'bg-muted' };

export function Dot({ tone, label, live = false }: { tone: Tone; label: string; live?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <span aria-hidden className="relative inline-flex h-2.5 w-2.5">
        {live && <span className={`absolute inset-0 rounded-full opacity-60 animate-ping motion-reduce:hidden ${DOT[tone]}`} />}
        <span className={`relative h-2.5 w-2.5 rounded-full ${DOT[tone]}`} />
      </span>
      {label}
    </span>
  );
}

export function claudeTone(c: RunnerStatus['claude']): { tone: Tone; text: string } {
  if (!c.signedIn) return { tone: 'danger', text: t('Non connecté', 'Not signed in') };
  if (c.expired) return { tone: 'warn', text: c.hasRefresh ? t('Jeton expiré, renouvellement au prochain run', 'Token expired, renewal at the next run') : t('Jeton expiré, reconnexion nécessaire', 'Token expired, sign-in required') };
  if (!c.hasRefresh && c.daysLeft !== null && c.daysLeft <= 14) return { tone: 'warn', text: t(`Expire dans ${c.daysLeft} j`, `Expires in ${c.daysLeft} d`) };
  return { tone: 'ok', text: c.hasRefresh ? t('Connecté (renouvellement automatique)', 'Signed in (automatic renewal)') : t('Connecté', 'Signed in') };
}

export function igState(ig: RunnerStatus['instagram']): { tone: Tone; text: string } {
  if (ig.ok) return { tone: 'ok', text: t(`Session valide${ig.username ? ` (@${ig.username})` : ''}`, `Valid session${ig.username ? ` (@${ig.username})` : ''}`) };
  if (ig.checkedAt) return { tone: 'danger', text: t(`Déconnecté (vérifié ${when(ig.checkedAt)})`, `Signed out (checked ${when(ig.checkedAt)})`) };
  return { tone: 'idle', text: t('Non vérifié', 'Not checked') };
}

export function jobState(j: RunnerStatus['jobs'][number]): { tone: Tone; text: string } {
  if (j.running) return { tone: 'warn', text: t('en cours', 'running') };
  if (j.lastResult && !j.lastResult.ok) return { tone: 'danger', text: j.consecutiveFailures > 1 ? t(`erreur ×${j.consecutiveFailures}`, `error ×${j.consecutiveFailures}`) : t('erreur', 'error') };
  if (!j.lastResult) return { tone: 'idle', text: t('jamais lancé', 'never run') };
  return { tone: 'ok', text: 'ok' };
}

// Complete literal class strings: Tailwind cannot see concatenated names.
export const TONE: Record<Tone, { frame: string; mark: IconName; markCls: string }> = {
  ok: { frame: 'border-ok/50 bg-ok/10 text-ok', mark: 'circleCheck', markCls: 'text-ok' },
  warn: { frame: 'border-warn/50 bg-warn/10 text-warn', mark: 'circleAlert', markCls: 'text-warn' },
  danger: { frame: 'border-danger/50 bg-danger/10 text-danger ring-4 ring-danger/15', mark: 'circleX', markCls: 'text-danger' },
  idle: { frame: 'border-border bg-surface-2 text-muted', mark: 'circleHelp', markCls: 'text-muted' },
};

/** The connector glyph in a tone-coloured frame, with the state mark on its corner (shape, not colour alone). */
export function ToneBadge({ glyph, tone, small = false, lift = false }: { glyph: IconName; tone: Tone; small?: boolean; lift?: boolean }) {
  const tn = TONE[tone];
  return (
    <span className={`relative flex ${small ? 'size-12' : 'size-14'} shrink-0 items-center justify-center rounded-2xl border ${tn.frame} ${lift ? 'transition-transform duration-200 ease-out group-hover:-translate-y-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-y-0' : ''}`}>
      <Icon name={glyph} size={small ? 22 : 26} />
      <span key={tone} className="pop-in absolute -right-1.5 -bottom-1.5 flex size-5 items-center justify-center rounded-full bg-surface">
        <Icon name={tn.mark} size={18} className={tn.markCls} />
      </span>
    </span>
  );
}

// Open dialogs, topmost last: only the top one reacts to Escape and Tab (a Confirm opens on top of a form dialog).
const open: symbol[] = [];
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** Modal shell: overlay, focus trap, Escape, focus restored to the opener. `className` sets the width. */
export function Dialog({ title, onClose, className = 'max-w-md', initialFocus, children }: { title: string; onClose: () => void; className?: string; initialFocus?: RefObject<HTMLElement | null>; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const opener = useRef(document.activeElement as HTMLElement | null).current; // read at first render: a child's autoFocus has moved focus by the time the effect runs
  useEffect(() => {
    const id = Symbol();
    open.push(id);
    const b = box.current;
    (initialFocus?.current ?? b?.querySelector<HTMLElement>('input:not([type="hidden"]), select, textarea') ?? b?.querySelector<HTMLElement>(FOCUSABLE) ?? b)?.focus();
    const key = (e: KeyboardEvent) => {
      if (open[open.length - 1] !== id) return;
      if (e.key === 'Escape') return latestClose.current();
      if (e.key !== 'Tab') return;
      const f = [...(box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const first = f[0];
      const last = f[f.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
      else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
      else if (!box.current?.contains(document.activeElement)) (e.preventDefault(), first.focus());
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
      open.splice(open.indexOf(id), 1);
      opener?.focus?.();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    // m-0: a parent's space-y margin would shorten the overlay whenever something (a Confirm) follows it
    <div className="fixed inset-0 z-[60] m-0 grid place-items-center bg-black/40 p-4 backdrop-blur-sm transition-opacity duration-200 ease-out starting:opacity-0">
      <div ref={box} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className={`glass-card pop-in max-h-[calc(100dvh-2rem)] w-full overflow-y-auto p-6 outline-none ${className}`}>
        {children}
      </div>
    </div>
  );
}

/** In-app confirmation (no window.confirm). Escape or "Annuler" closes. */
export function Confirm({ title, children, confirmLabel, onConfirm, onCancel }: { title: string; children: ReactNode; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null); // the safe default for a write
  return (
    <Dialog title={title} onClose={onCancel} initialFocus={cancelRef}>
      <div className="space-y-4">
        <h2 className="text-lg">{title}</h2>
        <div className="text-sm text-muted">{children}</div>
        <div className="flex justify-end gap-2">
          <button type="button" ref={cancelRef} onClick={onCancel} className="btn rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent">{t('Annuler', 'Cancel')}</button>
          <button type="button" onClick={onConfirm} className="btn rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg hover:brightness-110">{confirmLabel}</button>
        </div>
      </div>
    </Dialog>
  );
}
