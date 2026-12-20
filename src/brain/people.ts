import type { ServerContext } from './context.js';
import { BrainError, guardPath, isHigh, redact } from './gates.js';
import { obsidian } from './core.js';
import { buildFrontmatter, serializeNote } from './conventions.js';
import { normalizeTag } from './tags.js';
import { hintVaultWrite } from './memory/sync.js';
import { localYMD } from './agenda.js';
import { highExclusions, highTopics } from './routing/scope.js';
import { noteDomains, noteTags, domainLinkBlocked } from './adapters/obsidian.js';

/** The topic whose folder holds one profile note per person or pet. */
export const PEOPLE_TOPIC = 'people';

const FACT_LINE = /^- (\d{4}-\d{2}-\d{2}) — /;

/** One comparison key for names: accents, case and spacing do not matter ("Hélène" = "helene"). */
function nameKey(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function realDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Put `line` in the `## Facts` section, after the last fact dated <= `date` (before the first when all
 * are later, at the end of the section when it has none). Other lines never move. No section: appended.
 */
export function insertFact(body: string, line: string, date: string): string {
  const lines = body.split('\n');
  const h = lines.findIndex((l) => /^## +facts\s*$/i.test(l));
  if (h < 0) return `${body.trimEnd()}${body.trim() ? '\n\n' : ''}## Facts\n${line}\n`;
  let end = lines.findIndex((l, i) => i > h && /^#{1,2} /.test(l));
  if (end < 0) end = lines.length;
  let at = -1; // insert before this index
  let firstFact = -1;
  for (let i = h + 1; i < end; i++) {
    const m = FACT_LINE.exec(lines[i]!);
    if (!m) continue;
    if (firstFact < 0) firstFact = i;
    if (m[1]! <= date) {
      at = i + 1;
      while (at < end && /^[ \t]+\S/.test(lines[at]!)) at++; // a fact keeps its indented lines
    }
  }
  if (at < 0) {
    if (firstFact >= 0) at = firstFact;
    else {
      at = end;
      while (at > h + 1 && lines[at - 1]!.trim() === '') at--; // keep trailing blank lines after the line
    }
  }
  lines.splice(at, 0, line);
  return lines.join('\n');
}

interface RememberArgs { name: string; fact: string; date?: string; source?: string; create?: boolean; kind?: 'person' | 'pet' }
interface Remembered { path: string; created: boolean; added: boolean; line: string }

let queue: Promise<unknown> = Promise.resolve();

/**
 * Add one dated fact to a profile. One call at a time: the write is a read then a PUT of the whole
 * note, and an agent often sends several facts about one person in the same turn.
 */
export function rememberAbout(ctx: ServerContext, args: RememberArgs): Promise<Remembered> {
  const run = queue.then(() => remember(ctx, args));
  queue = run.catch(() => undefined);
  return run;
}

/** A profile's file name: what a path or a `[[wikilink]]` cannot carry becomes `-`. */
const fileTitle = (name: string): string => name.replace(/[\\/:*?"<>|#^[\]]/g, '-');

async function remember(ctx: ServerContext, args: RememberArgs): Promise<Remembered> {
  const { read, write } = obsidian(ctx);
  const topic = ctx.store.getTopic(PEOPLE_TOPIC);
  if (!topic) {
    throw new BrainError(
      'unknown_topic',
      `No '${PEOPLE_TOPIC}' topic: create a topic with slug '${PEOPLE_TOPIC}' (vault only) to keep profiles`,
    );
  }
  const folder = guardPath(ctx, ctx.store.folderForTopic(PEOPLE_TOPIC) ?? PEOPLE_TOPIC);

  const fact = args.fact.replace(/\s+/g, ' ').trim();
  const name = args.name.replace(/\s+/g, ' ').trim();
  if (!fact || !name) throw new BrainError('invalid_input', 'name and fact must not be empty');
  const date = args.date ?? localYMD(ctx.now());
  if (!realDate(date)) throw new BrainError('invalid_input', `'${date}' is not a real YYYY-MM-DD date`);

  let link = '';
  if (args.source) {
    const source = guardPath(ctx, args.source);
    if (!(await write.exists(source))) throw new BrainError('not_found', `Source note not found: ${source}`);
    const { frontmatter } = await read.readNote(source);
    const high = domainLinkBlocked(
      highExclusions(highTopics(ctx), () => false),
      source,
      noteTags(frontmatter),
      noteDomains(frontmatter),
    );
    if (high && !isHigh(ctx, [PEOPLE_TOPIC])) {
      throw new BrainError(
        'sensitivity_blocked',
        `'${source}' is a high-sensitivity note: a fact read in it must stay in its own topic, not in a profile`,
      );
    }
    link = ` ([[${source.replace(/\.md$/, '')}]])`;
  }
  const line = `- ${date} — ${fact}${link}`;

  // A profile is a note of the folder marked `type: profile`: a learned note or a lesson filed there is not a person.
  const notes = await read.listFolder(folder);
  const title = fileTitle(name);
  const keys = new Set([nameKey(name), nameKey(title)]); // "A/B" is found again in its file "A-B"
  const profileOf = async (path: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const fm = (await read.readNote(path)).frontmatter;
      return fm.type === 'profile' ? fm : undefined;
    } catch {
      return undefined; // a note with broken frontmatter is not a profile, and must not block the others
    }
  };
  // Titles first (one read each), then aliases: the exact name beats a nickname.
  const matches: typeof notes = [];
  for (const n of notes) if (keys.has(nameKey(n.title)) && (await profileOf(n.path))) matches.push(n);
  const titles: string[] = [];
  if (matches.length === 0) {
    // shortcut: one read per note of the folder when no title matches, upgrade to the memory index past a few hundred profiles.
    for (const n of notes) {
      const fm = await profileOf(n.path);
      if (!fm) continue;
      titles.push(n.title);
      const aliases = Array.isArray(fm.aliases) ? fm.aliases : [fm.aliases];
      if (aliases.some((a) => typeof a === 'string' && keys.has(nameKey(a)))) matches.push(n);
    }
  }
  if (matches.length > 1) {
    throw new BrainError('ambiguous', `'${name}' matches several profiles: ${matches.map((m) => m.path).join(' | ')}`);
  }

  const found = matches[0];
  if (found) {
    const note = await read.readNote(found.path);
    if (note.body.split('\n').some((l) => l.trim() === line)) {
      return { path: found.path, created: false, added: false, line: redact(line) };
    }
    await write.updateNote(found.path, serializeNote(note.frontmatter, insertFact(note.body, line, date)));
    hintVaultWrite(ctx, found.path);
    return { path: found.path, created: false, added: true, line: redact(line) };
  }

  if (args.create !== true) {
    throw new BrainError(
      'not_found',
      `No profile for '${name}'. Existing profiles: ${titles.join(', ') || 'none yet'}. Pass create: true (and kind: person|pet) to make a new one`,
    );
  }
  const path = guardPath(ctx, `${folder}/${title}.md`);
  if (await write.exists(path)) {
    throw new BrainError('target_exists', `A note already exists at '${path}' and is not a profile (a profile has 'type: profile' in its frontmatter)`);
  }
  const tags = [...new Set([...topic.tags, args.kind ?? 'person'].map(normalizeTag).filter(Boolean))];
  const fm = buildFrontmatter({
    domain: [PEOPLE_TOPIC],
    type: 'profile',
    created: ctx.now(),
    tags,
    extra: { aliases: [] },
  });
  await write.createNote(path, serializeNote(fm, `# ${title}\n\n## Facts\n${line}\n`));
  hintVaultWrite(ctx, path);
  return { path, created: true, added: true, line: redact(line) };
}
