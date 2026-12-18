import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  HealthStatus,
  Agendable,
  Schedulable,
  Searchable,
  AgendaEntry,
  AgendaScope,
  KnowledgeHit,
  NewEvent,
} from './types.js';
import type { FetchLike } from './obsidian.js';

/** Per-source slice of a topic record for Google Calendar routing. The first calendar is the write target. */
export const gcalRouteSchema = z
  .object({
    calendars: z.array(z.string()).default([]),
  })
  .strict();

export interface GcalAdapterOptions {
  /** your own OAuth client (Google Cloud) */
  clientId: string;
  clientSecret: string;
  /** granted once by the calendar's owner; the scope picked at that consent bounds what this adapter can do */
  refreshToken: string;
  now: () => string;
  timeZone?: string;
  fetchImpl?: FetchLike;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3/calendars';
const DAY = 86_400_000;
const HORIZON_DAYS = 60;
const SEARCH_REACH = 365 * DAY;

interface GEvent {
  id?: string;
  status?: string;
  summary?: string;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
}

/**
 * Google Calendar adapter (the owner's own OAuth refresh token): reads events into the agenda, finds
 * them by text (past ones included) and creates one-hour (or all-day) events. No edit, delete,
 * attendees or sync. A calendar is named by its id, or `primary`. The scope granted at consent
 * bounds what it can do: `calendar.events` to read and create, `calendar.events.readonly` to read
 * only (a create then answers 403).
 */
export class GcalAdapter implements Searchable, Agendable, Schedulable {
  readonly id = 'gcal';
  readonly external = true;
  readonly routeSchema = gcalRouteSchema;

  private readonly credentials: Record<string, string>;
  private readonly now: () => string;
  private readonly timeZone: string;
  private readonly fetchImpl: FetchLike;
  private token?: { value: string; expiresAt: number };

  constructor(opts: GcalAdapterOptions) {
    this.credentials = { client_id: opts.clientId, client_secret: opts.clientSecret, refresh_token: opts.refreshToken };
    this.now = opts.now;
    this.timeZone = opts.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<Response>);
  }

  private async accessToken(): Promise<string> {
    const nowMs = Date.parse(this.now());
    if (this.token && nowMs < this.token.expiresAt - 60_000) return this.token.value;
    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', ...this.credentials }).toString(),
    });
    if (!res.ok) throw new Error(`Google token request failed: HTTP ${res.status}`);
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error('Google token response had no access_token');
    this.token = { value: data.access_token, expiresAt: nowMs + (data.expires_in ?? 3600) * 1000 };
    return data.access_token;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.accessToken();
    const res = await this.fetchImpl(`${API}/${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    // a token Google no longer accepts must not stay cached for the rest of its hour
    if (res.status === 401) this.token = undefined;
    return res;
  }

  /** Wall clock `YYYY-MM-DD HH:MM:SS` of an instant in this adapter's zone, whatever offset Google wrote it in. */
  private wall(iso: string): string {
    return new Date(iso).toLocaleString('sv-SE', { timeZone: this.timeZone });
  }

  /** A calendar's events between two instants, recurring ones expanded, in start order. */
  private async events(calendar: string, fromMs: number, toMs: number, text?: string): Promise<GEvent[]> {
    const q = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '2500',
      timeMin: new Date(fromMs).toISOString(),
      timeMax: new Date(toMs).toISOString(),
      timeZone: this.timeZone,
      fields: 'items(id,status,summary,htmlLink,start,end)',
      ...(text ? { q: text } : {}),
    });
    const res = await this.request(`${encodeURIComponent(calendar)}/events?${q}`);
    // Throw, don't skip: the caller shows a warning; a silent skip would read as a free day.
    if (!res.ok) throw new Error(`Google Calendar '${calendar}' answered HTTP ${res.status}`);
    return ((await res.json()) as { items?: GEvent[] }).items ?? [];
  }

  /**
   * Local start of a live event: a plain `YYYY-MM-DD` when all-day, else `YYYY-MM-DD HH:MM:SS` read
   * in our zone. Undefined for a cancelled or dateless one.
   */
  private startOf(ev: GEvent): string | undefined {
    if (ev.status === 'cancelled') return undefined;
    return ev.start?.date ?? (ev.start?.dateTime ? this.wall(ev.start.dateTime) : undefined);
  }

  async healthcheck(): Promise<HealthStatus> {
    try {
      await this.accessToken();
      return { ok: true };
    } catch (e) {
      // short on purpose: the status page shows only `HTTP <n>`-style details
      return { ok: false, detail: /HTTP \d{3}/.exec((e as Error).message)?.[0] ?? 'jeton refusé' };
    }
  }

  // ── Agenda tier ─────────────────────────────────────────────────────────────
  /**
   * shortcut: fixed 60-day window and no pagination (2500 events per calendar); pass the horizon
   * through `Agendable.agenda` if `get_agenda days > 60` must show Google events.
   */
  async agenda(scopes: AgendaScope[]): Promise<AgendaEntry[]> {
    // A calendar routed by several topics is fetched once; its entries carry every routing topic.
    const calTopics = new Map<string, string[]>();
    for (const scope of scopes) {
      const { calendars } = gcalRouteSchema.parse(scope.route ?? { calendars: [] });
      for (const c of calendars) calTopics.set(c, [...(calTopics.get(c) ?? []), scope.topic]);
    }
    const today = this.wall(this.now()).slice(0, 10);
    const midnightUtc = Date.parse(`${today}T00:00:00Z`);
    const entries: AgendaEntry[] = [];
    for (const [calendar, topics] of calTopics) {
      // Over-fetch half a day either side (zone offsets run -12h..+14h); entries that ended before today drop below.
      const items = await this.events(
        calendar,
        midnightUtc - 14 * 3600e3,
        midnightUtc + (HORIZON_DAYS + 1) * DAY + 12 * 3600e3,
      );
      for (const ev of items) {
        const start = this.startOf(ev);
        if (!start) continue;
        const text = ev.summary || '(occupé)';
        // All-day events carry plain dates (end exclusive); timed ones an instant, read in our zone.
        const allDay = ev.start?.date !== undefined;
        const end = allDay ? ev.end?.date : ev.end?.dateTime ? this.wall(ev.end.dateTime) : undefined;
        // over by local midnight (an all-day end of `today`, or a timed end at 00:00:00) = not today's
        if (end !== undefined && end <= (allDay ? today : `${today} 00:00:00`)) continue;
        const startDate = start.slice(0, 10);
        const running = startDate < today;
        entries.push({
          title: text,
          text,
          kind: 'event',
          date: running ? today : startDate,
          ...(!allDay && !running ? { time: start.slice(11, 16) } : {}),
          uri: ev.htmlLink ?? '',
          domain: topics,
          meta: { calendar },
        });
      }
    }
    return entries;
  }

  // ── Gather tier: search ─────────────────────────────────────────────────────
  /**
   * Events Google matches on `query` (title, description, place, guests), from a year back to a year
   * ahead, nearest to today first: a report written afterwards finds the appointment it is about.
   * An empty query (the graph drill-down) lists what is coming.
   *
   * shortcut: one page (2500 events) per calendar and a fixed one-year reach; pass a range through
   * `SearchOptions` if older appointments must be found.
   */
  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const { calendars } = gcalRouteSchema.parse(route ?? { calendars: [] });
    const text = query.trim();
    const nowMs = Date.parse(this.now());
    const today = Date.parse(`${this.wall(this.now()).slice(0, 10)}T00:00:00Z`);
    const found: Array<{ away: number; hit: KnowledgeHit }> = [];
    for (const calendar of calendars) {
      const items = await this.events(calendar, nowMs - (text ? SEARCH_REACH : 0), nowMs + SEARCH_REACH, text);
      for (const ev of items) {
        const start = this.startOf(ev);
        if (!start) continue;
        const date = start.slice(0, 10);
        const time = start.length > 10 ? start.slice(11, 16) : undefined;
        found.push({
          away: Math.abs(Date.parse(`${date}T00:00:00Z`) - today),
          hit: {
            source: this.id,
            title: ev.summary || '(occupé)',
            excerpt: time ? `${date} ${time}` : date,
            uri: ev.htmlLink ?? '',
            meta: { calendar, kind: 'event', date, ...(time ? { time } : {}) },
          },
        });
      }
    }
    // Array.sort is stable: events of one day keep Google's start order. Google gives no relevance, so
    // the rank is the score (as Immich does): without one the merge would sink every event last.
    return found
      .sort((a, b) => a.away - b.away)
      .slice(0, limit)
      .map((f, i) => ({ ...f.hit, score: 1 - i / Math.max(limit, 1) }));
  }

  // ── Create tier ─────────────────────────────────────────────────────────────
  async createEvent(route: unknown, event: NewEvent): Promise<{ uri: string; created: boolean } | undefined> {
    const calendar = gcalRouteSchema.parse(route ?? { calendars: [] }).calendars[0];
    if (!calendar) return undefined;
    const { text, date, time, description } = event;
    // the tool only checks the shape: refuse `2026-13-01` and `2026-02-31` here, in words
    const day = Date.parse(`${date}T00:00:00Z`);
    if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== date) {
      throw new Error(`Not a real date: ${date}`);
    }
    const id = createHash('sha256').update([calendar, date, time ?? '', text].join('\0')).digest('hex');
    const at = (ms: number, len: number): string => new Date(ms).toISOString().slice(0, len);
    const [start, end] = time
      ? [
          { dateTime: `${date}T${time}:00`, timeZone: this.timeZone },
          // wall-clock arithmetic through UTC keeps the result independent of the machine's zone
          { dateTime: at(Date.parse(`${date}T${time}:00Z`) + 3600e3, 19), timeZone: this.timeZone },
        ]
      : [{ date }, { date: at(Date.parse(`${date}T00:00:00Z`) + DAY, 10) }];
    const base = `${encodeURIComponent(calendar)}/events`;
    const res = await this.request(base, {
      method: 'POST',
      body: JSON.stringify({ id, summary: text, ...(description ? { description } : {}), start, end }),
    });
    if (res.ok) return { uri: ((await res.json()) as GEvent).htmlLink ?? '', created: true };
    if (res.status !== 409) {
      throw new Error(`Google Calendar '${calendar}' refused the event: HTTP ${res.status}`);
    }
    const prior = await this.request(`${base}/${id}`);
    if (!prior.ok) throw new Error(`Google Calendar '${calendar}' event lookup failed: HTTP ${prior.status}`);
    const found = (await prior.json()) as GEvent;
    if (found.status === 'cancelled') {
      throw new Error('This exact event was deleted in Google Calendar: restore it there or change the text');
    }
    return { uri: found.htmlLink ?? '', created: false };
  }
}
