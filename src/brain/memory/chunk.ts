import { createHash } from 'node:crypto';
import { headingBlocks } from '../conventions.js';

export const MAX_CHUNK_CHARS = 3000;

export interface Chunk {
  /** Leaf heading ('' for the preamble). */
  heading: string;
  /** Ancestor headings joined with ` > `, leaf last ('' for the preamble). */
  headingPath: string;
  text: string;
  hash: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const FENCED = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[`~]*[ \t]*(?=\n|$)|$)/gm;

/** Split text into pieces of at most `max` chars, on paragraph boundaries (a lone huge paragraph is cut hard). */
function splitText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = '';
  const flush = (): void => {
    if (cur.trim()) out.push(cur);
    cur = '';
  };
  for (const para of text.split(/\n{2,}/)) {
    if (para.length > max) {
      flush();
      for (let i = 0; i < para.length; i += max) out.push(para.slice(i, i + max));
    } else if (cur && cur.length + para.length + 2 > max) {
      flush();
      cur = para;
    } else {
      cur = cur ? `${cur}\n\n${para}` : para;
    }
  }
  flush();
  return out;
}

/** Chunk a note body by ATX heading (≤ 3,000 chars each). Empty and code-fence-only sections are skipped. */
export function chunkNote(body: string): Chunk[] {
  const out: Chunk[] = [];
  const stack: { level: number; heading: string }[] = [];
  for (const b of headingBlocks(body.replace(/\r\n/g, '\n'))) {
    if (b.level > 0) {
      while (stack.length && stack[stack.length - 1]!.level >= b.level) stack.pop();
      stack.push({ level: b.level, heading: b.heading });
    }
    const headingPath = b.level > 0 ? stack.map((h) => h.heading).join(' > ') : '';
    // The heading line alone, or only fenced code under it, carries nothing worth embedding.
    const prose = b.text.replace(FENCED, '').replace(/^ {0,3}#{1,6}[ \t].*$/m, '').trim();
    if (!prose) continue;
    for (const text of splitText(b.text.trim(), MAX_CHUNK_CHARS)) {
      out.push({ heading: b.heading, headingPath, text, hash: sha256(`${headingPath}\n${text}`) });
    }
  }
  return out;
}
