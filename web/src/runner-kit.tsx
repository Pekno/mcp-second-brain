import { useEffect, useRef, type ReactNode } from 'react';
import type { RunnerStatus } from './api';

// Formatting and small widgets shared by the Status and Jobs screens.
export const nf = new Intl.NumberFormat('fr-FR');
export const usd = (n: number) => `$${n.toFixed(2)}`;
export const tokensText = (n: number) => (n >= 1_000_000 ? `${(n / 1e6).toFixed(1)} M` : n >= 10_000 ? `${Math.round(n / 1000)} k` : nf.format(n));
export const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
export const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

export type Tone = 'ok' | 'warn' | 'danger' | 'idle';
const DOT: Record<Tone, string> = { ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', idle: 'bg-muted' };

export function Dot({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${DOT[tone]}`} />
      {label}
    </span>
  );
}

export function claudeTone(c: RunnerStatus['claude']): { tone: Tone; text: string } {
  if (!c.signedIn) return { tone: 'danger', text: 'Non connecté' };
  if (c.expired) return { tone: 'warn', text: c.hasRefresh ? 'Jeton expiré, renouvellement au prochain run' : 'Jeton expiré, reconnexion nécessaire' };
  if (!c.hasRefresh && c.daysLeft !== null && c.daysLeft <= 14) return { tone: 'warn', text: `Expire dans ${c.daysLeft} j` };
  return { tone: 'ok', text: c.hasRefresh ? 'Connecté (renouvellement automatique)' : 'Connecté' };
}

export function jobState(j: RunnerStatus['jobs'][number]): { tone: Tone; text: string } {
  if (j.running) return { tone: 'warn', text: 'en cours' };
  if (j.lastResult && !j.lastResult.ok) return { tone: 'danger', text: j.consecutiveFailures > 1 ? `erreur ×${j.consecutiveFailures}` : 'erreur' };
  if (!j.lastResult) return { tone: 'idle', text: 'jamais lancé' };
  return { tone: 'ok', text: 'ok' };
}

/** In-app confirmation (no window.confirm). Escape or "Annuler" closes. */
export function Confirm({ title, children, confirmLabel, onConfirm, onCancel }: { title: string; children: ReactNode; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const latestCancel = useRef(onCancel);
  latestCancel.current = onCancel;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus(); // the safe default for a write
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return latestCancel.current();
      if (e.key !== 'Tab') return;
      const f = [...(box.current?.querySelectorAll<HTMLElement>('button, [href], input, [tabindex]:not([tabindex="-1"])') ?? [])];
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
      opener?.focus?.();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/40 p-4">
      <div ref={box} role="dialog" aria-modal="true" aria-label={title} className="glass-card w-full max-w-md space-y-4 p-6">
        <h2 className="text-lg">{title}</h2>
        <div className="text-sm text-muted">{children}</div>
        <div className="flex justify-end gap-2">
          <button type="button" ref={cancelRef} onClick={onCancel} className="rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent">Annuler</button>
          <button type="button" onClick={onConfirm} className="rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg">{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
