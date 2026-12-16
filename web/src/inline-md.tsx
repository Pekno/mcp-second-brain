import type { ReactNode } from 'react';
import { safeHttpUrl } from './api';

// `code` | **bold** | *italic* | [text](url) — first match wins, scanned left to right.
const TOKEN = /`([^`]+)`|\*\*(.+?)\*\*|\*(.+?)\*|\[([^\]]+)\]\(([^)\s]+)\)/;

/**
 * Tiny inline-markdown renderer: React elements only (text goes through React's escaping), no raw HTML
 * ever, links only for http(s). Anything it does not recognise stays plain text.
 */
export function renderInline(text: string, keyPrefix = ''): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let n = 0;
  while (rest) {
    const m = TOKEN.exec(rest);
    if (!m) {
      out.push(rest);
      break;
    }
    if (m.index > 0) out.push(rest.slice(0, m.index));
    const key = `${keyPrefix}${n++}`;
    if (m[1] !== undefined) out.push(<code key={key} className="rounded bg-forest-900/10 px-1 text-[0.9em]">{m[1]}</code>);
    else if (m[2] !== undefined) out.push(<strong key={key}>{renderInline(m[2], `${key}-`)}</strong>);
    else if (m[3] !== undefined) out.push(<em key={key}>{renderInline(m[3], `${key}-`)}</em>);
    else {
      const href = safeHttpUrl(m[5]!);
      out.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="text-forest-700 underline">
            {m[4]}
          </a>
        ) : (
          m[4]
        ),
      );
    }
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}
