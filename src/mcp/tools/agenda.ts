import { z } from 'zod';
import type { ServerContext } from '../../brain/context.js';
import type { ToolDef, ToolFactory } from './types.js';
import { ok, guard } from './types.js';
import * as core from '../../brain/core.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');
const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:MM');

export const getAgenda: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'get_agenda',
  config: {
    title: 'Get agenda',
    description:
      'Deadlines, reminders and appointments across every time-aware source: vault notes (frontmatter `due:` / ' +
      '`remind:`, unchecked `- [ ] text 📅 YYYY-MM-DD` task lines), GitHub open milestones and ' +
      'Google Calendar events. ' +
      'Returns overdue / due_today / upcoming within `days`, each item citing its source ' +
      '(note path or URL). Pass `topic` to narrow to one topic and its sub-topics. ' +
      'Use `create_reminder` to add one and `complete_task` to close one.',
    inputSchema: {
      days: z.number().int().min(0).max(365).default(7).describe('Horizon in days (0 = today only)'),
      topic: z.string().optional().describe('Topic slug; includes its sub-topics'),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(await core.getAgenda(ctx, (args.days as number | undefined) ?? 7, args.topic as string | undefined)),
    ),
});

export const createReminder: ToolFactory = (ctx: ServerContext): ToolDef => ({
  name: 'create_reminder',
  config: {
    title: 'Create reminder',
    description:
      'Create a dated reminder or appointment. Pass `note_path` to attach it to an existing note ' +
      'as a task line in the vault (`- [ ] text 📅 date`) — the reminder inherits that note\'s ' +
      'context. Add `appointment: true` when that item is an appointment (a visit, a meeting) ' +
      'rather than a to-do: the event is created in the Google Calendar routed by the note\'s own ' +
      'topic (`domain`) and the note keeps one dated line linking to it ' +
      '(`- 📅 date text ([rendez-vous](url))`); it stays a task line when no calendar may take it ' +
      '(none routed, or a `high` note). To link a note to an event that already exists, append that ' +
      'same line with `append_to_note`, taking the `uri` from `get_agenda` or `search_knowledge`. ' +
      'Without `note_path`, pass `topic`: a standalone item is an appointment (e.g. a ' +
      'dentist visit), created in Google Calendar when the topic routes one, otherwise as a ' +
      'reminder note with `due:` frontmatter in the topic\'s folder; the result says where it ' +
      'landed (`source` for a calendar event, `path` for a vault note). Add `time` (HH:MM) for ' +
      'an individual push notification at that moment on the day itself (vault reminders), on ' +
      'top of the morning digest; a calendar event is one hour long and Google notifies it.',
    inputSchema: {
      text: z.string().describe('What to be reminded of'),
      date: DATE.describe('Due date, YYYY-MM-DD'),
      time: TIME.optional().describe('Optional HH:MM (local) — a vault reminder gets a timed push that day; a calendar event starts then'),
      note_path: z.string().optional().describe('Existing note to attach the reminder to'),
      appointment: z
        .boolean()
        .optional()
        .describe('With `note_path`: create a calendar event and link it from the note, instead of a task line'),
      topic: z.string().optional().describe('Topic slug for a standalone reminder note'),
    },
  },
  handler: (args) =>
    guard(async () =>
      ok(
        await core.createReminder(ctx, {
          text: String(args.text),
          date: String(args.date),
          time: args.time ? String(args.time) : undefined,
          note_path: args.note_path ? String(args.note_path) : undefined,
          appointment: args.appointment === true,
          topic: args.topic !== undefined ? String(args.topic) : undefined,
        }),
      ),
    ),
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
    guard(async () =>
      ok(
        await core.completeTask(ctx, {
          note_path: String(args.note_path),
          text: args.text !== undefined ? String(args.text) : undefined,
          date: args.date as string | undefined,
        }),
      ),
    ),
});

export const agendaTools: ToolFactory[] = [getAgenda, createReminder, completeTask];
