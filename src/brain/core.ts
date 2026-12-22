import type { ServerContext } from './context.js';
import { isExternalAdapter, isReadable, isSearchable, type KnowledgeHit } from './adapters/types.js';
import { BrainError, guardPath, guardReadPath, externalBlocked, isHigh, redact, redactDeep } from './gates.js';
import { isSafeVaultPath, normalizeVaultPath } from './security.js';
import { vaultPathInScope, vaultNoteLinked, highTopics, highExclusions } from './routing/scope.js';
import { noteDomains, noteTags, domainLinkBlocked } from './adapters/obsidian.js';
import { buildFrontmatter, noteOutline, noteSection, serializeNote, validateDomain } from './conventions.js';
import { normalizeTag } from './tags.js';
import { hintVaultWrite } from './memory/sync.js';
import { lintVault, type LintNote, type LintReport } from './lint.js';
import { collectAgenda, formatDigest, localYMD, DIGEST_HORIZON_DAYS, type AgendaItem } from './agenda.js';

/**
 * One function per operation. Each applies path, scope, sensitivity and redaction itself and returns
 * plain data; a refusal throws a `BrainError` carrying the `code` the tools surface. The MCP tools,
 * the web UI, the prompts and the digest all call these — no way in re-implements a gate.
 */

/** Resolve the Obsidian writable/readable adapter or throw. */
export function obsidian(ctx: ServerContext) {
  const read = ctx.registry.readable('obsidian');
  const write = ctx.registry.writable('obsidian');
  if (!read || !write) throw new BrainError('adapter_unavailable', 'Obsidian adapter is not configured');
  return { read, write };
}

// ── tag-write ────────────────────────────────────────────────────────────────

export async function tagResource(
  ctx: ServerContext,
  args: { topic: string; source: string; ref: string; tags?: string[] },
): Promise<{ source: string; ref: string; tags: string[] }> {
  const slug = args.topic;
  const topic = ctx.store.getTopic(slug);
  if (!topic) throw new BrainError('unknown_topic', `Topic '${slug}' not found`);

  const source = args.source;
  const tagger = ctx.registry.taggable(source);
  if (!tagger) {
    throw new BrainError('adapter_unavailable', `Adapter '${source}' has no tag-write capability`);
  }

  const tags = [...new Set((args.tags ?? topic.tags).map(normalizeTag).filter(Boolean))];
  if (tags.length === 0) {
    throw new BrainError('no_tags', `No tags to apply (topic '${slug}' has no canonical tags; pass tags=)`);
  }

  // Sensitivity gate: a high topic (or any descendant of one) must never push to an external source.
  if (externalBlocked(ctx, tagger, [slug])) {
    throw new BrainError(
      'sensitivity_blocked',
      `Blocked: high-sensitivity topic '${slug}' cannot tag external source '${source}'`,
    );
  }

  // Managed connection: an external ref can't be route-verified, and attaching an in-scope tag
  // to it would pull that document INTO the scope (get_document trusts the tag) — refuse, as
  // get_related does.
  if (ctx.scope && isExternalAdapter(tagger)) {
    throw new BrainError(
      'scope_blocked',
      `Tagging external source '${source}' is unavailable on a scoped connection`,
    );
  }

  // Vault refs cross the path guard + scope check; external refs (e.g. a document id) are opaque.
  const ref = isExternalAdapter(tagger) ? args.ref : guardPath(ctx, args.ref);

  await tagger.tagResource(ref, tags);
  if (!isExternalAdapter(tagger)) hintVaultWrite(ctx, ref);
  return { source, ref, tags };
}

// ── notes ────────────────────────────────────────────────────────────────────

export async function readNote(
  ctx: ServerContext,
  rawPath: string,
  opts: { outline?: boolean; section?: string } = {},
) {
  const { read } = obsidian(ctx);
  const note = await read.readNote(await guardReadPath(ctx, rawPath, read));
  const body = redact(note.body); // redact BEFORE splitting: no mode can return a raw secret
  const { path } = note;
  let frontmatter = redactDeep(note.frontmatter); // same rule as the body: no mode returns a raw secret
  // Read through the domain link (outside the in-scope folders): out-of-scope topic names stay hidden.
  if (ctx.scope && !vaultPathInScope(ctx, path) && Array.isArray(frontmatter.domain)) {
    frontmatter = { ...frontmatter, domain: frontmatter.domain.filter((d) => typeof d === 'string' && ctx.store.hasTopic(d)) };
  }
  // outline wins when both are passed
  if (opts.outline) return { path, frontmatter, outline: noteOutline(body) };
  if (opts.section !== undefined) {
    const text = noteSection(body, opts.section);
    if (text === null) {
      const heads = noteOutline(body).filter((e) => e.level > 0);
      const list = heads
        .slice(0, 30)
        .map((e) => `${'#'.repeat(e.level)} ${e.heading}`)
        .join(' | ');
      throw new BrainError(
        'section_not_found',
        `No section '${opts.section}'. Available${heads.length > 30 ? ' (first 30)' : ''}: ${list || 'none'}`,
      );
    }
    return { path, frontmatter, body: text };
  }
  return { path, frontmatter, body };
}

/** Drop paths a guard refuses (private, traversal, out of scope) — used on listings. */
function visiblePaths<T extends { path: string }>(ctx: ServerContext, notes: T[]): T[] {
  return notes.filter((n) => {
    try {
      guardPath(ctx, n.path);
      return true;
    } catch {
      return false;
    }
  });
}

export async function listTopicNotes(ctx: ServerContext, slug: string) {
  const { read } = obsidian(ctx);
  const folder = ctx.store.folderForTopic(slug);
  if (!folder) throw new BrainError('unknown_topic', `Topic '${slug}' has no Obsidian folder`);
  guardPath(ctx, folder);
  return { notes: visiblePaths(ctx, await read.listFolder(folder)) };
}

export async function scanVault(
  ctx: ServerContext,
  args: { folder?: string; include_frontmatter?: boolean; limit?: number },
) {
  const { read } = obsidian(ctx);
  // ponytail: 'inbox' is the conventional staging topic; fall back to a full-vault walk if absent.
  const raw = args.folder !== undefined ? args.folder : (ctx.store.folderForTopic('inbox') ?? '');
  // '' is the whole vault; any other folder crosses the path guard before it reaches the vault (invariant #1).
  // Only the normalizer, not the scope check: a scoped caller may scan above its folders, the listing is filtered below.
  const scope = raw === '' ? '' : normalizeVaultPath(raw, ctx.config.VAULT_PRIVATE_PREFIX);

  // Drop _Private/, traversal, etc. BEFORE any frontmatter read — same guard as list_notes.
  const safe = visiblePaths(ctx, await read.walk(scope));

  const limit = args.limit;
  const truncated = limit !== undefined && safe.length > limit;
  const picked = truncated ? safe.slice(0, limit) : safe;

  let notes: Array<{ path: string; title: string; domain?: unknown; tags?: unknown }> = picked;
  if (args.include_frontmatter === true) {
    // ponytail: N reads; only when explicitly requested.
    notes = [];
    for (const n of picked) {
      const note = await read.readNote(n.path);
      notes.push({
        path: n.path,
        title: n.title,
        domain: note.frontmatter.domain ?? [],
        tags: note.frontmatter.tags ?? [],
      });
    }
  }
  return { notes, count: notes.length, truncated };
}

export async function createNote(
  ctx: ServerContext,
  args: {
    topic: string;
    title: string;
    body: string;
    type?: string;
    tags?: string[];
    extra_frontmatter?: Record<string, unknown>;
  },
) {
  const { write } = obsidian(ctx);
  const slug = args.topic;
  const topic = ctx.store.getTopic(slug);
  if (!topic) throw new BrainError('unknown_topic', `Unknown topic '${slug}'`);
  const folder = ctx.store.folderForTopic(slug) ?? slug;

  const safeTitle = args.title.replace(/[\\/:*?"<>|]/g, '-').trim();
  const path = guardPath(ctx, `${folder}/${safeTitle}.md`);

  // The vault PUT replaces silently — never let a same-titled create wipe an existing note.
  if (await write.exists(path)) {
    throw new BrainError(
      'target_exists',
      `A note already exists at '${path}' — change it with update_note or append_to_note, or pick another title`,
    );
  }

  // Stamp the topic's canonical tags alongside any caller-supplied ones, in canonical form.
  const tags = [...new Set([...topic.tags, ...(args.tags ?? [])].map(normalizeTag).filter(Boolean))];
  const fm = buildFrontmatter({
    domain: [slug],
    type: args.type as 'note' | undefined,
    created: ctx.now(),
    tags,
    extra: args.extra_frontmatter,
  });
  const note = await write.createNote(path, serializeNote(fm, args.body));
  hintVaultWrite(ctx, path);
  return { path: note.path, frontmatter: redactDeep(note.frontmatter) };
}

export async function updateNote(
  ctx: ServerContext,
  args: { path: string; body?: string; frontmatter_patch?: Record<string, unknown> },
) {
  const { read, write } = obsidian(ctx);
  const path = guardPath(ctx, args.path);
  const current = await read.readNote(path);

  const merged = { ...current.frontmatter, ...(args.frontmatter_patch ?? {}) };
  if ('domain' in merged) validateDomain(merged.domain, (s) => ctx.store.hasTopic(s));
  const newBody = args.body !== undefined ? args.body : current.body;
  const note = await write.updateNote(path, serializeNote(merged, newBody));
  hintVaultWrite(ctx, path);
  return { path: note.path, frontmatter: redactDeep(note.frontmatter) };
}

export async function appendNote(ctx: ServerContext, args: { path: string; content: string }) {
  const { write } = obsidian(ctx);
  const path = guardPath(ctx, args.path);
  await write.appendNote(path, args.content);
  hintVaultWrite(ctx, path);
  return { path, appended: true };
}

export async function moveNote(
  ctx: ServerContext,
  args: { path: string; topic: string; confirm?: boolean },
) {
  const { read, write } = obsidian(ctx);
  const from = guardPath(ctx, args.path);
  const slug = args.topic;
  if (!ctx.store.hasTopic(slug)) throw new BrainError('unknown_topic', `Unknown topic '${slug}'`);
  if (args.confirm !== true) throw new BrainError('confirmation_required', 'move_note requires confirm: true');

  const folder = ctx.store.folderForTopic(slug) ?? slug;
  const filename = from.split('/').pop()!;
  const to = guardPath(ctx, `${folder}/${filename}`);

  // Refuse to overwrite a different note already at the destination (pre-mutation, so a
  // collision leaves both notes untouched).
  if (to !== from && (await write.exists(to))) {
    throw new BrainError('target_exists', `A note already exists at '${to}'`);
  }

  // Update `domain` to the destination topic before moving.
  const current = await read.readNote(from);
  const fm = { ...current.frontmatter, domain: [slug] };
  await write.updateNote(from, serializeNote(fm, current.body));
  if (to !== from) await write.moveNote(from, to);
  hintVaultWrite(ctx, from, to);
  return { from, to, domain: [slug] };
}

// ── vault health ─────────────────────────────────────────────────────────────

const LINT_READ_CONCURRENCY = 8;

/** Deterministic lint over every visible note (one walk + one read per note, 8 at a time). */
export async function vaultHealth(ctx: ServerContext): Promise<LintReport & { unreadable: number }> {
  const { read } = obsidian(ctx);
  const paths = visiblePaths(ctx, await read.walk(''));
  const notes: LintNote[] = [];
  let unreadable = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const p = paths[next++]!;
      try {
        const n = await read.readNote(p.path);
        notes.push({ path: p.path, frontmatter: n.frontmatter, body: n.body });
      } catch {
        unreadable++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINT_READ_CONCURRENCY, paths.length) }, worker));
  notes.sort((a, b) => a.path.localeCompare(b.path)); // reads finish out of order — keep samples stable
  const report = lintVault(notes, ctx.store.listTopics().map((t) => t.slug), localYMD(ctx.now()));
  // Samples carry note-derived text (paths, tags, sources) — redact before it is cached or returned.
  const samples = Object.fromEntries(
    Object.entries(report.samples).map(([k, v]) => [k, v.map(redact)]),
  ) as LintReport['samples'];
  return { ...report, samples, unreadable };
}

// ── agenda ───────────────────────────────────────────────────────────────────

/** Today's agenda within `days`, note-derived text redacted (invariant #2). */
export async function agendaItems(
  ctx: ServerContext,
  days: number,
  topic?: string,
): Promise<{ today: string; items: AgendaItem[]; warnings: string[] }> {
  if (topic && !ctx.store.hasTopic(topic)) throw new BrainError('unknown_topic', `Unknown topic '${topic}'`);
  const today = localYMD(ctx.now());
  const { items, warnings } = await collectAgenda(ctx, today, days, topic);
  return {
    today,
    items: items.map((i) => ({ ...i, text: redact(i.text), title: redact(i.title) })),
    warnings,
  };
}

/** Agenda split into overdue / due_today / upcoming (the `get_agenda` shape). */
export async function getAgenda(ctx: ServerContext, days: number, topic?: string) {
  const { today, items, warnings } = await agendaItems(ctx, days, topic);
  return {
    today,
    overdue: items.filter((i) => i.daysUntil < 0),
    due_today: items.filter((i) => i.daysUntil === 0),
    upcoming: items.filter((i) => i.daysUntil > 0),
    warnings,
  };
}

/** Redacted plain-text digest over the digest horizon — what the `daily_briefing` prompt embeds. */
export async function agendaDigest(ctx: ServerContext) {
  const today = localYMD(ctx.now());
  const { items, warnings } = await collectAgenda(ctx, today, DIGEST_HORIZON_DAYS);
  return { today, digest: redact(formatDigest(items, ctx.config.APP_LANGUAGE)), warnings };
}

export async function createReminder(
  ctx: ServerContext,
  args: { text: string; date: string; time?: string; note_path?: string; topic?: string; appointment?: boolean },
) {
  const { write } = obsidian(ctx);
  const { text, date } = args;
  const when = args.time ? `${date} ${args.time}` : date;
  const taskLine = `\n- [ ] ${text} 📅 ${when}\n`;

  if (args.note_path) {
    const path = guardPath(ctx, args.note_path);
    if (!(await write.exists(path))) {
      throw new BrainError('not_found', `Note not found: ${path} — omit note_path to create a standalone reminder`);
    }
    if (args.appointment) {
      const made = await noteAppointment(ctx, path, text, date, args.time);
      if (made) return made;
    }
    await write.appendNote(path, taskLine);
    hintVaultWrite(ctx, path);
    return { path, date, attached: true };
  }

  const slug = args.topic ?? '';
  const topic = ctx.store.getTopic(slug);
  if (!topic) {
    throw new BrainError('unknown_topic', slug ? `Unknown topic '${slug}'` : 'Provide note_path or topic');
  }
  // One home per item: a standalone reminder is an appointment, so it lives in the calendar this
  // topic routes, when there is one and sensitivity lets it leave the box (invariant #3).
  for (const cal of ctx.registry.schedulable()) {
    const route = topic.sources[cal.id];
    if (route === undefined || externalBlocked(ctx, cal, [slug])) continue;
    const made = await cal.createEvent(route, {
      text: redact(text),
      date,
      time: args.time,
      description: `Second Brain · ${slug}`,
    });
    if (made) return { uri: made.uri, date, source: cal.id, created: made.created };
  }
  const folder = ctx.store.folderForTopic(slug) ?? slug;
  const safeTitle = text.replace(/[\\/:*?"<>|]/g, '-').trim();
  const path = guardPath(ctx, `${folder}/${safeTitle}.md`);

  // A note with that title already exists: append the reminder as a task line instead of
  // clobbering it (PUT is wholesale) — additive, never destructive.
  if (await write.exists(path)) {
    await write.appendNote(path, taskLine);
    hintVaultWrite(ctx, path);
    return { path, date, attached: true };
  }

  const fm = buildFrontmatter({
    domain: [slug],
    created: ctx.now(),
    tags: [...new Set(topic.tags.map(normalizeTag).filter(Boolean))],
    extra: { due: when },
  });
  const note = await write.createNote(path, serializeNote(fm, ''));
  hintVaultWrite(ctx, path);
  return { path: note.path, date, attached: false };
}

/**
 * An appointment taken from a note: the event goes to the calendar routed by one of the note's own
 * topics (`domain`), and the note keeps one dated line linking to it. The line has no checkbox, so
 * the vault agenda does not list the appointment a second time: the calendar stays its one home.
 * Undefined when no calendar may take it (no topic of the note routes one, or the note is `high`).
 */
async function noteAppointment(ctx: ServerContext, path: string, text: string, date: string, time?: string) {
  const { read, write } = obsidian(ctx);
  const { frontmatter, body } = await read.readNote(path);
  const domains = noteDomains(frontmatter);
  // Invariant #3: `high` by any of its marks (a high topic's folder, route tag, or slug in `domain`).
  const high = domainLinkBlocked(highExclusions(highTopics(ctx), () => false), path, noteTags(frontmatter), domains);
  for (const cal of ctx.registry.schedulable()) {
    if (high && isExternalAdapter(cal)) continue;
    for (const slug of domains) {
      const route = ctx.store.getTopic(slug)?.sources[cal.id];
      if (route === undefined) continue;
      const made = await cal.createEvent(route, {
        text: redact(text),
        date,
        time,
        description: redact(`Second Brain · ${path}`),
      });
      if (!made) continue;
      const line = `- 📅 ${time ? `${date} ${time}` : date} ${text}${made.uri ? ` ([rendez-vous](${made.uri}))` : ''}`;
      // asked twice, the event is the same one: the note keeps a single line
      if (!body.includes(line)) {
        await write.appendNote(path, `\n${line}\n`);
        hintVaultWrite(ctx, path);
      }
      return { path, date, uri: made.uri, source: cal.id, created: made.created, attached: true };
    }
  }
  return undefined;
}

/** Unchecked task line, split so the box can be flipped in place. */
const UNCHECKED = /^(\s*[-*]\s+\[) (\]\s+.*)$/;

export async function completeTask(
  ctx: ServerContext,
  args: { note_path: string; text?: string; date?: string },
) {
  const { read, write } = obsidian(ctx);
  const path = guardPath(ctx, args.note_path);
  const note = await read.readNote(path);

  if (args.text === undefined) {
    const fm = { ...note.frontmatter, status: 'done' };
    await write.updateNote(path, serializeNote(fm, note.body));
    hintVaultWrite(ctx, path);
    return { path, status: 'done' };
  }

  const { text, date } = args;
  const lines = note.body.split('\n');
  const matches = lines
    .map((line, idx) => ({ line, idx }))
    .filter(({ line }) => UNCHECKED.test(line) && line.includes(text) && (!date || line.includes(date)));

  if (matches.length === 0) {
    const open = lines.filter((l) => UNCHECKED.test(l)).map((l) => l.trim());
    throw new BrainError(
      'not_found',
      `No open task matching '${text}' in ${path}.` +
        (open.length > 0 ? ` Open tasks: ${open.join(' | ')}` : ' No open tasks in this note.'),
    );
  }
  if (matches.length > 1) {
    throw new BrainError(
      'ambiguous',
      `${matches.length} open tasks match '${text}' in ${path}: ` +
        `${matches.map((m) => m.line.trim()).join(' | ')} — narrow with date or fuller text.`,
    );
  }

  const { line, idx } = matches[0]!;
  lines[idx] = line.replace(UNCHECKED, '$1x$2');
  const body = lines.join('\n');
  // Notes without frontmatter stay frontmatter-less — don't graft an empty block on.
  const markdown = Object.keys(note.frontmatter).length > 0 ? serializeNote(note.frontmatter, body) : body;
  await write.updateNote(path, markdown);
  hintVaultWrite(ctx, path);
  return { path, completed: lines[idx]!.trim() };
}

// ── relations ────────────────────────────────────────────────────────────────

export async function relatedResources(
  ctx: ServerContext,
  args: { ref: string; source: string; limit: number },
) {
  const { source, limit } = args;
  const adapter = ctx.registry.get(source);
  if (!adapter) throw new BrainError('adapter_unavailable', `Source '${source}' is not configured`);

  // Managed connection: external relations can't be route-verified (a related document may sit
  // outside the scope's tags) — refuse rather than leak. Vault relations are path-checked below.
  if (ctx.scope && isExternalAdapter(adapter)) {
    throw new BrainError(
      'scope_blocked',
      `Relations on external source '${source}' are unavailable on a scoped connection — use its search tool instead`,
    );
  }

  const relatable = ctx.registry.relatable(source);
  if (!relatable) {
    // A source with no relationship signal (e.g. GitHub, whose real graph is code) yields nothing
    // rather than erroring — the same graceful-degrade shape the search fan-out uses.
    return { source, related: [], tags: [], warnings: [`Source '${source}' exposes no relationships`] };
  }

  // Resolve the anchor's sensitivity. For a LOCAL readable source (the vault), the note's `domain`
  // frontmatter names its topic(s); effective sensitivity is ancestor-max over them, and the ref
  // is a vault path (normalize it — invariant #1). External sources carry no local-topic
  // sensitivity, so the anchor stays `normal`.
  let ref = args.ref;
  let anchorTags: string[] = [];
  let high = false;
  if (isReadable(adapter) && !isExternalAdapter(adapter)) {
    // An out-of-scope anchor simply doesn't exist here (not_found, not scope_blocked).
    try {
      ref = await guardReadPath(ctx, ref, adapter);
    } catch (e) {
      if ((e as BrainError).code !== 'scope_blocked') throw e;
      throw new BrainError('not_found', `Note not found: ${normalizeVaultPath(ref, ctx.config.VAULT_PRIVATE_PREFIX)}`);
    }
    try {
      const note = await adapter.readNote(ref);
      anchorTags = Array.isArray(note.frontmatter.tags) ? (note.frontmatter.tags as unknown[]).map(String) : [];
      const domains = Array.isArray(note.frontmatter.domain)
        ? (note.frontmatter.domain as unknown[]).map(String)
        : [];
      high = isHigh(ctx, domains);
    } catch {
      /* unreadable anchor — let relations() surface the real error below */
    }
  }

  // Gate (invariant #3, fail-safe): never resolve relations for high-sensitivity content via an
  // EXTERNAL source — that would be an off-box query about a `high` topic. Local-to-local stays
  // allowed (the vault never leaves the box).
  if (high && isExternalAdapter(adapter)) {
    throw new BrainError('sensitivity_blocked', `Refusing external source '${source}' for high-sensitivity '${ref}'`);
  }

  const hits = await relatable.relations(ref, limit);
  // Managed connection: related notes outside the scoped folders don't exist here, unless domain-linked.
  const reachable = await Promise.all(
    hits.map(
      async (h) =>
        h.source !== 'obsidian' ||
        // Defense in depth: never surface a private/unsafe vault path as a node (invariant #1).
        (isSafeVaultPath(h.uri, ctx.config.VAULT_PRIVATE_PREFIX) &&
          (vaultPathInScope(ctx, h.uri) || (isReadable(adapter) && (await vaultNoteLinked(ctx, h.uri, adapter))))),
    ),
  );
  const related = hits
    .filter((_, i) => reachable[i])
    // Redact secrets from any excerpt before it leaves (invariant #2).
    .map((h) => {
      const clean = redact(h.excerpt);
      return clean !== h.excerpt ? { ...h, excerpt: clean } : h;
    });

  return { source, ref, related, tags: anchorTags };
}

// ── UI drill-down ────────────────────────────────────────────────────────────

export interface TopicSourceResult {
  adapterId: string;
  available: boolean;
  gated?: boolean;
  count?: number;
  /** count is a top-N cap, not the true total */
  capped?: boolean;
  items?: { title: string; uri: string; excerpt: string }[];
  /** the route filter this source was queried with — shown on no-results so a tag mismatch is obvious */
  filter?: unknown;
  warning?: string;
}

export interface TopicResources {
  slug: string;
  label: string;
  sensitivity: string;
  persona: string | null;
  routes_when: string | null;
  tags: string[];
  sources: TopicSourceResult[];
}

const DRILLDOWN_LIMIT = 25;

/**
 * Lazy per-topic drill-down: query each source adapter for real, cited hits. Applies the
 * sensitivity gate (high topics never reach an external source) and redacts excerpts before they
 * leave. A dead source degrades to a `warning` rather than failing the panel.
 */
export async function topicResources(
  ctx: ServerContext,
  slug: string,
): Promise<TopicResources | { error: string }> {
  const t = ctx.store.getTopic(slug);
  if (!t) return { error: `topic '${slug}' not found` };

  const effectiveSensitivity = ctx.store.effectiveSensitivity(slug);
  const sources: TopicSourceResult[] = [];
  for (const [adapterId, route] of Object.entries(t.sources)) {
    const adapter = ctx.registry.get(adapterId);
    if (!adapter) {
      sources.push({ adapterId, available: false });
      continue;
    }
    if (externalBlocked(ctx, adapter, [slug])) {
      sources.push({ adapterId, available: true, gated: true });
      continue;
    }
    try {
      // Prefer exact folder enumeration for a readable source (real count, no relevance guessing);
      // otherwise let a searchable source's own route filters (paperless tags, github repos) drive
      // the list via an EMPTY query — a junk text query (tags joined) matches nothing full-text.
      const readable = ctx.registry.readable(adapterId);
      const folder =
        typeof (route as { folder?: unknown } | null)?.folder === 'string'
          ? (route as { folder: string }).folder
          : undefined;
      if (readable && folder) {
        // Defense in depth: a stored route folder crosses the path guard before it reaches the REST
        // API, so a pre-existing `..` value can't traverse the vault (a bad folder throws → warning).
        const notes = (await readable.listFolder(guardPath(ctx, folder))).filter((n) => n.title !== '_index'); // hide any legacy _index.md (no longer scaffolded)
        sources.push({
          adapterId,
          available: true,
          count: notes.length,
          capped: notes.length > DRILLDOWN_LIMIT,
          items: notes.slice(0, DRILLDOWN_LIMIT).map((n) => ({ title: n.title, uri: n.path, excerpt: '' })),
        });
      } else if (isSearchable(adapter)) {
        const hits: KnowledgeHit[] = await adapter.search('', route, DRILLDOWN_LIMIT);
        const items = hits.map((h) => ({ title: h.title, uri: h.uri, excerpt: redact(h.excerpt) }));
        sources.push({
          adapterId,
          available: true,
          count: items.length,
          capped: items.length >= DRILLDOWN_LIMIT,
          items,
          filter: route,
        });
      } else {
        // Registered but neither folder-readable nor searchable — nothing to enumerate.
        sources.push({ adapterId, available: true });
      }
    } catch (err) {
      sources.push({ adapterId, available: true, warning: (err as Error).message });
    }
  }

  return {
    slug: t.slug,
    label: t.label,
    sensitivity: effectiveSensitivity,
    persona: ctx.store.layeredPersona(slug),
    routes_when: t.routes_when,
    tags: t.tags,
    sources,
  };
}
