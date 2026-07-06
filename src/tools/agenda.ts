import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, fail, guard } from './types.js';
import { collectAgenda, localYMD } from '../agenda.js';
import { normalizeVaultPath, scanForSecrets } from '../security.js';
import { buildFrontmatter, serializeNote } from '../conventions.js';
import { normalizeTag } from '../tags.js';
import { obsidian } from './notes.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');
const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:MM');

/** Unchecked task line, split so the box can be flipped in place. */
const UNCHECKED = /^(\s*[-*]\s+\[) (\]\s+.*)$/;

export const getAgenda: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_agenda',
  config: {
    title: 'Get agenda',
    description:
      'Deadlines and reminders across every time-aware source: vault notes (frontmatter `due:` / ' +
      '`remind:`, unchecked `- [ ] text 📅 YYYY-MM-DD` task lines) and GitHub open milestones. ' +
      'Returns overdue / due_today / upcoming within `days`, each item citing its source ' +
      '(note path or URL). Pass `topic` to narrow to one topic and its sub-topics. ' +
      'Use `create_reminder` to add one and `complete_task` to close one.',
    inputSchema: {
      days: z.number().int().min(0).max(365).default(7).describe('Horizon in days (0 = today only)'),
      topic: z.string().optional().describe('Topic slug; includes its sub-topics'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const days = (args.days as number | undefined) ?? 7;
      const topic = args.topic as string | undefined;
      if (topic && !ctx.store.hasTopic(topic)) {
        return fail('unknown_topic', `Unknown topic '${topic}'`);
      }
      const today = localYMD(ctx.now());
      const { items, warnings } = await collectAgenda(ctx, today, days, topic);
      // Redact secrets from anything note-derived before it leaves the tool (invariant #2).
      const clean = items.map((i) => ({
        ...i,
        text: scanForSecrets(i.text).clean,
        title: scanForSecrets(i.title).clean,
      }));
      return ok({
        today,
        overdue: clean.filter((i) => i.daysUntil < 0),
        due_today: clean.filter((i) => i.daysUntil === 0),
        upcoming: clean.filter((i) => i.daysUntil > 0),
        warnings,
      });
    }),
});

export const createReminder: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'create_reminder',
  config: {
    title: 'Create reminder',
    description:
      'Create a dated reminder in the vault. Pass `note_path` to attach it to an existing note ' +
      'as a task line (`- [ ] text 📅 date`) — the reminder inherits that note\'s context ' +
      '(e.g. a dentist appointment on the note holding the dentist documents). Without ' +
      '`note_path`, pass `topic`: a standalone reminder note is created in the topic\'s folder ' +
      'with `due:` frontmatter. Add `time` (HH:MM) for an individual push notification at that ' +
      'moment on the day itself, on top of the morning digest.',
    inputSchema: {
      text: z.string().describe('What to be reminded of'),
      date: DATE.describe('Due date, YYYY-MM-DD'),
      time: TIME.optional().describe('Optional HH:MM (local) — triggers a timed push that day'),
      note_path: z.string().optional().describe('Existing note to attach the reminder to'),
      topic: z.string().optional().describe('Topic slug for a standalone reminder note'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const { write } = obsidian(ctx);
      const text = String(args.text);
      const date = String(args.date);
      const when = args.time ? `${date} ${String(args.time)}` : date;
      const taskLine = `\n- [ ] ${text} 📅 ${when}\n`;

      if (args.note_path) {
        const path = normalizeVaultPath(String(args.note_path), ctx.config.VAULT_PRIVATE_PREFIX);
        if (!(await write.exists(path))) {
          return fail('not_found', `Note not found: ${path} — omit note_path to create a standalone reminder`);
        }
        await write.appendNote(path, taskLine);
        return ok({ path, date, attached: true });
      }

      const slug = String(args.topic ?? '');
      const topic = ctx.store.getTopic(slug);
      if (!topic) {
        return fail('unknown_topic', slug ? `Unknown topic '${slug}'` : 'Provide note_path or topic');
      }
      const folder = ctx.store.folderForTopic(slug) ?? slug;
      const safeTitle = text.replace(/[\\/:*?"<>|]/g, '-').trim();
      const path = normalizeVaultPath(`${folder}/${safeTitle}.md`, ctx.config.VAULT_PRIVATE_PREFIX);

      // A note with that title already exists: append the reminder as a task line instead of
      // clobbering it (PUT is wholesale) — additive, never destructive.
      if (await write.exists(path)) {
        await write.appendNote(path, taskLine);
        return ok({ path, date, attached: true });
      }

      const fm = buildFrontmatter({
        domain: [slug],
        created: ctx.now(),
        tags: [...new Set(topic.tags.map(normalizeTag).filter(Boolean))],
        extra: { due: when },
      });
      const note = await write.createNote(path, serializeNote(fm, ''));
      return ok({ path: note.path, date, attached: false });
    }),
});

export const completeTask: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'complete_task',
  config: {
    title: 'Complete task / reminder',
    description:
      'Close a reminder. With `text`: finds the single unchecked task line containing it ' +
      '(disambiguate with `date`) and checks its box — nothing else in the note changes. ' +
      'Without `text`: sets `status: done` on the note, retiring its `due:`/`remind:` ' +
      'frontmatter reminders from the agenda.',
    inputSchema: {
      note_path: z.string().describe('Vault note holding the task or reminder'),
      text: z.string().optional().describe('Task text to match; omit to mark the whole note done'),
      date: DATE.optional().describe('Disambiguates when several tasks share the text'),
    },
  },
  handler: (args) =>
    guard(async () => {
      const { read, write } = obsidian(ctx);
      const path = normalizeVaultPath(String(args.note_path), ctx.config.VAULT_PRIVATE_PREFIX);
      const note = await read.readNote(path);

      if (args.text === undefined) {
        const fm = { ...note.frontmatter, status: 'done' };
        await write.updateNote(path, serializeNote(fm, note.body));
        return ok({ path, status: 'done' });
      }

      const text = String(args.text);
      const date = args.date as string | undefined;
      const lines = note.body.split('\n');
      const matches = lines
        .map((line, idx) => ({ line, idx }))
        .filter(
          ({ line }) => UNCHECKED.test(line) && line.includes(text) && (!date || line.includes(date)),
        );

      if (matches.length === 0) {
        const open = lines.filter((l) => UNCHECKED.test(l)).map((l) => l.trim());
        return fail(
          'not_found',
          `No open task matching '${text}' in ${path}.` +
            (open.length > 0 ? ` Open tasks: ${open.join(' | ')}` : ' No open tasks in this note.'),
        );
      }
      if (matches.length > 1) {
        return fail(
          'ambiguous',
          `${matches.length} open tasks match '${text}' in ${path}: ` +
            `${matches.map((m) => m.line.trim()).join(' | ')} — narrow with date or fuller text.`,
        );
      }

      const { line, idx } = matches[0]!;
      lines[idx] = line.replace(UNCHECKED, '$1x$2');
      const body = lines.join('\n');
      // Notes without frontmatter stay frontmatter-less — don't graft an empty block on.
      const markdown =
        Object.keys(note.frontmatter).length > 0 ? serializeNote(note.frontmatter, body) : body;
      await write.updateNote(path, markdown);
      return ok({ path, completed: lines[idx]!.trim() });
    }),
});

export const agendaTools: ToolFactory[] = [getAgenda, createReminder, completeTask];
