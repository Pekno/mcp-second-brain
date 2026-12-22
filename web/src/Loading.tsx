import { t } from './i18n';

/** Small pulsing-bars loader. The label is read by screen readers only. */
export function Loading({ label = t('Chargement…', 'Loading…'), className = '' }: { label?: string; className?: string }) {
  return (
    <div role="status" aria-live="polite" className={`flex items-center gap-1 py-3 ${className}`}>
      <span aria-hidden className="flex h-5 items-center gap-1">
        <span className="loader-bar" />
        <span className="loader-bar" />
        <span className="loader-bar" />
      </span>
      <span className="sr-only">{label}</span>
    </div>
  );
}
