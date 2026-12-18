import { describe, it, expect } from 'vitest';
import { GcalAdapter } from '../src/brain/adapters/gcal.js';
import type { FetchLike } from '../src/brain/adapters/obsidian.js';

const NOW = '2026-07-06T12:00:00.000Z';
const TZ = 'Europe/Paris';
const CREDS = { clientId: 'cid', clientSecret: 'csecret', refreshToken: 'rtok' };

interface Call {
  url: string;
  method: string;
  body?: string;
  auth?: string;
}

function setup(respond: (c: Call) => Response | undefined, now: () => string = () => NOW) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = { url, method: init?.method ?? 'GET', body: init?.body as string | undefined, auth: headers.Authorization };
    calls.push(call);
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return respond(call) ?? new Response('', { status: 404 });
  };
  const adapter = new GcalAdapter({ ...CREDS, now, timeZone: TZ, fetchImpl });
  return { adapter, calls, eventCalls: () => calls.filter((c) => !c.url.includes('oauth2')) };
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

describe('GcalAdapter token', () => {
  it('exchanges the refresh token for an access token and caches it', async () => {
    const { adapter, calls, eventCalls } = setup(() => json({ items: [] }));
    await adapter.agenda([{ topic: 't', route: { calendars: ['primary'] } }]);
    await adapter.agenda([{ topic: 't', route: { calendars: ['primary'] } }]);
    const tokenCalls = calls.filter((c) => c.url.includes('oauth2'));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]!.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(tokenCalls[0]!.body))).toEqual({
      grant_type: 'refresh_token',
      client_id: 'cid',
      client_secret: 'csecret',
      refresh_token: 'rtok',
    });
    expect(eventCalls()).toHaveLength(2);
    expect(eventCalls().every((c) => c.auth === 'Bearer tok')).toBe(true);
  });

  it('asks for a new token once the cached one expired, and after a 401', async () => {
    let t = NOW;
    let status = 200;
    const { adapter, calls } = setup(() => json({ items: [] }, status), () => t);
    const scopes = [{ topic: 't', route: { calendars: ['a@x.com'] } }];
    const tokenCalls = () => calls.filter((c) => c.url.includes('oauth2')).length;
    await adapter.agenda(scopes);
    t = '2026-07-06T12:59:30.000Z'; // inside the last minute of the hour
    await adapter.agenda(scopes);
    expect(tokenCalls()).toBe(2);
    status = 401;
    await expect(adapter.agenda(scopes)).rejects.toThrow('HTTP 401');
    status = 200;
    await adapter.agenda(scopes);
    expect(tokenCalls()).toBe(3);
  });

  it('healthcheck reports a rejected token request', async () => {
    // a revoked or expired refresh token answers 400 invalid_grant
    const fetchImpl: FetchLike = async () => new Response('{"error":"invalid_grant"}', { status: 400 });
    const adapter = new GcalAdapter({ ...CREDS, now: () => NOW, fetchImpl });
    expect(await adapter.healthcheck()).toEqual({ ok: false, detail: 'HTTP 400' });
  });
});

describe('GcalAdapter.agenda', () => {
  it('maps all-day, timed, running and cancelled events; fetches a shared calendar once', async () => {
    const { adapter, eventCalls } = setup(() =>
      json({
        items: [
          { id: '1', summary: 'Anniversaire', htmlLink: 'https://g/1', start: { date: '2026-07-10' }, end: { date: '2026-07-11' } },
          { id: '2', summary: 'Dentiste', htmlLink: 'https://g/2', start: { dateTime: '2026-07-08T14:30:00+02:00' }, end: { dateTime: '2026-07-08T15:30:00+02:00' } },
          { id: '3', summary: 'Vacances', htmlLink: 'https://g/3', start: { date: '2026-07-04' }, end: { date: '2026-07-09' } },
          { id: '4', summary: 'Annulé', status: 'cancelled', htmlLink: 'https://g/4', start: { date: '2026-07-09' }, end: { date: '2026-07-10' } },
          { id: '5', htmlLink: 'https://g/5', start: { dateTime: '2026-07-09T09:00:00+02:00' }, end: { dateTime: '2026-07-09T10:00:00+02:00' } },
          { id: '6', summary: 'Fini hier', htmlLink: 'https://g/6', start: { date: '2026-07-04' }, end: { date: '2026-07-06' } },
        ],
      }),
    );
    const entries = await adapter.agenda([
      { topic: 'family', route: { calendars: ['a@x.com'] } },
      { topic: 'work', route: { calendars: ['a@x.com'] } },
    ]);

    const calls = eventCalls();
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/calendar/v3/calendars/a%40x.com/events');
    expect(url.searchParams.get('singleEvents')).toBe('true');
    expect(url.searchParams.get('orderBy')).toBe('startTime');
    expect(url.searchParams.get('timeZone')).toBe(TZ);
    // today's local midnight with half a day of margin, to 60 days ahead
    expect(url.searchParams.get('timeMin')).toBe('2026-07-05T10:00:00.000Z');
    expect(url.searchParams.get('timeMax')).toBe('2026-09-05T12:00:00.000Z');

    expect(entries.map((e) => [e.text, e.date, e.time])).toEqual([
      ['Anniversaire', '2026-07-10', undefined],
      ['Dentiste', '2026-07-08', '14:30'],
      ['Vacances', '2026-07-06', undefined], // running: today, no time, never overdue
      ['(occupé)', '2026-07-09', '09:00'],
    ]);
    expect(entries[1]).toMatchObject({ kind: 'event', uri: 'https://g/2', domain: ['family', 'work'], meta: { calendar: 'a@x.com' } });
  });

  it('reads dates in its own zone: today rolls at local midnight, whatever offset Google wrote', async () => {
    // 22:30 UTC is already 00:30 on the 7th in Paris
    const { adapter, eventCalls } = setup(
      () =>
        json({
          items: [
            { summary: 'Fini à minuit', htmlLink: 'https://g/1', start: { dateTime: '2026-07-06T22:00:00+02:00' }, end: { dateTime: '2026-07-07T00:00:00+02:00' } },
            { summary: 'En cours', htmlLink: 'https://g/2', start: { dateTime: '2026-07-06T23:00:00+02:00' }, end: { dateTime: '2026-07-07T01:00:00+02:00' } },
            { summary: 'Matin', htmlLink: 'https://g/3', start: { dateTime: '2026-07-07T07:00:00Z' }, end: { dateTime: '2026-07-07T08:00:00Z' } },
          ],
        }),
      () => '2026-07-06T22:30:00.000Z',
    );
    const entries = await adapter.agenda([{ topic: 't', route: { calendars: ['a@x.com'] } }]);
    expect(new URL(eventCalls()[0]!.url).searchParams.get('timeMin')).toBe('2026-07-06T10:00:00.000Z');
    expect(entries.map((e) => [e.text, e.date, e.time])).toEqual([
      ['En cours', '2026-07-07', undefined],
      ['Matin', '2026-07-07', '09:00'],
    ]);
  });

  it('rejects when a calendar answers non-OK so the collector can warn', async () => {
    const { adapter } = setup(() => new Response('', { status: 404 }));
    await expect(adapter.agenda([{ topic: 't', route: { calendars: ['gone@x.com'] } }])).rejects.toThrow(
      "Google Calendar 'gone@x.com' answered HTTP 404",
    );
  });
});

describe('GcalAdapter.search', () => {
  it('asks Google for the text a year back and ahead, and returns the nearest events first', async () => {
    const { adapter, eventCalls } = setup(() =>
      json({
        items: [
          { summary: 'Dentiste', htmlLink: 'https://g/old', start: { dateTime: '2026-01-12T09:00:00+01:00' } },
          { summary: 'Dentiste annulé', status: 'cancelled', htmlLink: 'https://g/x', start: { date: '2026-07-06' } },
          { summary: 'Dentiste contrôle', htmlLink: 'https://g/last', start: { dateTime: '2026-07-02T12:30:00Z' } },
          { htmlLink: 'https://g/next', start: { date: '2026-07-20' }, end: { date: '2026-07-21' } },
        ],
      }),
    );
    const hits = await adapter.search(' dentiste ', { calendars: ['a@x.com'] }, 2);

    const url = new URL(eventCalls()[0]!.url);
    expect(url.pathname).toBe('/calendar/v3/calendars/a%40x.com/events');
    expect(url.searchParams.get('q')).toBe('dentiste');
    expect(url.searchParams.get('singleEvents')).toBe('true');
    expect(url.searchParams.get('timeMin')).toBe('2025-07-06T12:00:00.000Z');
    expect(url.searchParams.get('timeMax')).toBe('2027-07-06T12:00:00.000Z');
    // the past visit of four days ago comes before the one in two weeks; January falls off the limit
    expect(hits).toEqual([
      {
        source: 'gcal',
        title: 'Dentiste contrôle',
        excerpt: '2026-07-02 14:30',
        uri: 'https://g/last',
        meta: { calendar: 'a@x.com', kind: 'event', date: '2026-07-02', time: '14:30' },
        score: 1,
      },
      {
        source: 'gcal',
        title: '(occupé)',
        excerpt: '2026-07-20',
        uri: 'https://g/next',
        meta: { calendar: 'a@x.com', kind: 'event', date: '2026-07-20' },
        score: 0.5,
      },
    ]);
  });

  it('lists what is coming for an empty query (the drill-down), over every routed calendar', async () => {
    const { adapter, eventCalls } = setup((c) =>
      json({
        items: c.url.includes('b%40x.com')
          ? [{ summary: 'B', htmlLink: 'https://g/b', start: { date: '2026-07-07' } }]
          : [{ summary: 'A', htmlLink: 'https://g/a', start: { date: '2026-07-09' } }],
      }),
    );
    const hits = await adapter.search('', { calendars: ['a@x.com', 'b@x.com'] }, 10);
    const first = new URL(eventCalls()[0]!.url).searchParams;
    expect(first.has('q')).toBe(false);
    expect(first.get('timeMin')).toBe(NOW);
    expect(hits.map((h) => h.title)).toEqual(['B', 'A']);
  });

  it('sends nothing without a calendar, and rejects when one answers non-OK so the search can warn', async () => {
    const { adapter, calls } = setup(() => new Response('', { status: 403 }));
    expect(await adapter.search('x', { calendars: [] }, 5)).toEqual([]);
    expect(calls).toHaveLength(0);
    await expect(adapter.search('x', { calendars: ['a@x.com'] }, 5)).rejects.toThrow(
      "Google Calendar 'a@x.com' answered HTTP 403",
    );
  });
});

describe('GcalAdapter.createEvent', () => {
  const created = () => json({ htmlLink: 'https://g/new' }, 200);

  it('returns undefined and sends nothing when the route has no calendar', async () => {
    const { adapter, calls } = setup(() => created());
    expect(await adapter.createEvent({ calendars: [] }, { text: 'x', date: '2026-07-10' })).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('refuses a date that does not exist, before any request', async () => {
    const { adapter, calls } = setup(() => created());
    for (const date of ['2026-02-31', '2026-13-01']) {
      await expect(adapter.createEvent({ calendars: ['a@x.com'] }, { text: 'x', date })).rejects.toThrow('Not a real date');
    }
    expect(calls).toHaveLength(0);
  });

  it('inserts a timed event one hour long, with a deterministic id, in the first calendar', async () => {
    const { adapter, eventCalls } = setup(() => created());
    const ev = { text: 'Dentiste', date: '2026-07-10', time: '23:30', description: 'Second Brain · health' };
    const res = await adapter.createEvent({ calendars: ['a@x.com', 'b@x.com'] }, ev);
    expect(res).toEqual({ uri: 'https://g/new', created: true });
    const call = eventCalls()[0]!;
    expect(call.method).toBe('POST');
    expect(new URL(call.url).pathname).toBe('/calendar/v3/calendars/a%40x.com/events');
    const body = JSON.parse(call.body!);
    expect(body).toMatchObject({
      summary: 'Dentiste',
      description: 'Second Brain · health',
      start: { dateTime: '2026-07-10T23:30:00', timeZone: TZ },
      end: { dateTime: '2026-07-11T00:30:00', timeZone: TZ },
    });
    expect(body.id).toMatch(/^[0-9a-f]{64}$/);
    await adapter.createEvent({ calendars: ['a@x.com'] }, ev);
    expect(JSON.parse(eventCalls()[1]!.body!).id).toBe(body.id);
  });

  it('inserts an all-day event ending the next day', async () => {
    const { adapter, eventCalls } = setup(() => created());
    await adapter.createEvent({ calendars: ['a@x.com'] }, { text: 'Férié', date: '2026-07-31' });
    expect(JSON.parse(eventCalls()[0]!.body!)).toMatchObject({ start: { date: '2026-07-31' }, end: { date: '2026-08-01' } });
  });

  it('answers created:false on 409 and throws when the existing event was cancelled', async () => {
    let cancelled = false;
    const { adapter } = setup((c) =>
      c.method === 'POST'
        ? new Response('', { status: 409 })
        : json({ status: cancelled ? 'cancelled' : 'confirmed', htmlLink: 'https://g/old' }),
    );
    const ev = { text: 'x', date: '2026-07-10' };
    expect(await adapter.createEvent({ calendars: ['a@x.com'] }, ev)).toEqual({ uri: 'https://g/old', created: false });
    cancelled = true;
    await expect(adapter.createEvent({ calendars: ['a@x.com'] }, ev)).rejects.toThrow('deleted in Google Calendar');
  });

  it('throws with the HTTP status on any other refusal (403 = read-only share)', async () => {
    const { adapter } = setup(() => new Response('', { status: 403 }));
    await expect(adapter.createEvent({ calendars: ['a@x.com'] }, { text: 'x', date: '2026-07-10' })).rejects.toThrow('HTTP 403');
  });
});
