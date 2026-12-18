# Adding a source integration (adapter)

This is the step-by-step guide for wiring a new API into the brain — the thing the *generic adapter
pattern* exists to make cheap. The goal: **a new source costs one new file plus a few lines of
wiring, and nothing else in the codebase changes.**

We'll add a real worked example end-to-end: **Linkding** (a self-hosted bookmarks manager with a
REST API). The same shape applies to Readwise, Immich, Miniflux, a second Paperless, etc.

> Background on *why* it's built this way: [the README](../README.md#why-a-generic-adapter-pattern).
> The invariants you must not break: [CLAUDE.md](../CLAUDE.md).

---

## 0. The contract in one screen

Every adapter implements the base [`Adapter`](../src/brain/adapters/types.ts) (`id` + `healthcheck`) and
then **opts into capabilities** by implementing their interfaces:

| Capability | Interface | Methods | Used by |
|---|---|---|---|
| Search/gather | `Searchable` | `search(query, route, limit)` + `routeSchema` | routing engine (`search_knowledge`) |
| Read notes | `Readable` | `readNote`, `listFolder`, `walk` | note tools, `get_related`, `scan_vault` |
| Write notes | `Writable` | `createNote`, `updateNote`, `appendNote`, `moveNote`, `deleteNote`, `exists` + `routeSchema` | write tools, scaffolding |
| Create tags | `Taggable` | `ensureTag` | topic scaffolding |
| Relations | `Relatable` | `relations(ref, limit)` | `get_related` |
| Schedule | `Schedulable` | `createEvent(route, event)` — create one dated event where the topic's route points (`undefined` = no place to write; idempotent) | `create_reminder` (standalone, or `appointment` from a note; never `high`) |
| Agenda | `Agendable` | `agenda(scopes)` — dated items (deadlines, milestones) in the source's own terms | `get_agenda`, `daily_briefing` prompt, ntfy digest scheduler |

Most new "API tools like GitHub" are **gather** sources, so they implement **`Searchable`** and that's
it. Routing, taxonomy, tools, and the `sources` schema all pick it up through the
[`AdapterRegistry`](../src/brain/adapters/registry.ts) — there is no central list to edit.

`Searchable` requires a **`routeSchema`**: a strict zod object describing *this adapter's slice* of a
topic's `sources` map. The store validates `sources[<your-id>]` against it automatically.

> Naming tip: if your route filters by tags, call the field **`tags`** (and treat an empty match as
> "return nothing", like Paperless/Immich do). Managed connections
> ([`src/brain/routing/scope.ts`](../src/brain/routing/scope.ts)) read that shared vocabulary generically —
> `tags` (and `folder` for path-based sources) — so a well-named route gets scope containment for
> free; an adapter routed by an in-scope topic with an empty/unnamed route is treated as
> unconstrained for that scope.

`search` returns `KnowledgeHit[]`:

```ts
interface KnowledgeHit {
  source: string;   // your adapter id
  title: string;
  excerpt: string;  // snippet relevant to the query (gets secret-scanned before leaving)
  uri: string;      // citation — a URL or vault path
  meta?: Record<string, unknown>;
  score?: number;   // 0..1; the engine sorts by this
}
```

---

## 1. Add config + an availability flag

[`src/brain/config.ts`](../src/brain/config.ts) — add the env keys (optional, so the server still runs without
them) and an availability flag so the adapter is only constructed when configured.

```ts
const schema = z.object({
  // …existing keys…
  LINKDING_URL: z.string().url().optional(),
  LINKDING_TOKEN: z.string().optional(),
});

// in loadConfig(), extend the availability object:
const available: AdapterAvailability = {
  obsidian: Boolean(config.OBSIDIAN_API_URL && config.OBSIDIAN_API_KEY),
  paperless: Boolean(config.PAPERLESS_URL && config.PAPERLESS_TOKEN),
  github: Boolean(config.GITHUB_PAT && config.GITHUB_OWNER),
  linkding: Boolean(config.LINKDING_URL && config.LINKDING_TOKEN), // ← new
};
```

Add the same keys to [`.env.example`](../.env.example) with placeholders, and extend the
`AdapterAvailability` interface with `linkding: boolean`.

---

## 2. Write the adapter

Create `src/brain/adapters/linkding.ts`. Copy the shape of an existing gather adapter
([`paperless.ts`](../src/brain/adapters/paperless.ts) / [`github.ts`](../src/brain/adapters/github.ts)). Two
patterns to keep:

- **Take an injectable `fetchImpl?: FetchLike`** (defaulting to global `fetch`) so the adapter is
  testable without a network.
- **Build citations** as real URLs so the agent can link back.

```ts
import { z } from 'zod';
import type { KnowledgeHit, HealthStatus, Searchable } from './types.js';
import type { FetchLike } from './obsidian.js';

/** This adapter's slice of a topic's `sources` map: which bookmark tags this topic cares about. */
export const linkdingRouteSchema = z
  .object({ tags: z.array(z.string()).default([]) })
  .strict();
export type LinkdingRoute = z.infer<typeof linkdingRouteSchema>;

export interface LinkdingAdapterOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
}

interface LinkdingBookmark {
  id: number;
  url: string;
  title: string;
  description?: string;
  tag_names?: string[];
}

export class LinkdingAdapter implements Searchable {
  readonly id = 'linkding';
  readonly routeSchema = linkdingRouteSchema;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: LinkdingAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.fetchImpl =
      opts.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<Response>);
  }

  private request(path: string): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}/api${path}`, {
      headers: { Authorization: `Token ${this.token}` },
    });
  }

  async healthcheck(): Promise<HealthStatus> {
    try {
      const res = await this.request('/bookmarks/?limit=1');
      return res.ok ? { ok: true } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const { tags } = linkdingRouteSchema.parse(route ?? { tags: [] });
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    for (const t of tags) params.append('q', `#${t}`); // linkding tag syntax

    const res = await this.request(`/bookmarks/?${params.toString()}`);
    if (!res.ok) throw new Error(`Linkding search failed (${res.status})`);
    const data = (await res.json()) as { results?: LinkdingBookmark[] };

    return (data.results ?? []).slice(0, limit).map((b) => ({
      source: this.id,
      title: b.title || b.url,
      excerpt: (b.description ?? '').slice(0, 200) || '(bookmark)',
      uri: b.url,
      meta: { id: b.id, tags: b.tag_names },
    }));
  }
}
```

That's the whole integration. Notice what you did **not** touch: the routing engine, the taxonomy
store, the `sources` column, or any tool.

---

## 3. Register it

[`src/mcp/server.ts`](../src/mcp/server.ts) — one block in `buildContext`, gated on the availability flag:

```ts
import { LinkdingAdapter } from './adapters/linkding.js';

if (available.linkding) {
  registry.register(new LinkdingAdapter({ baseUrl: config.LINKDING_URL!, token: config.LINKDING_TOKEN! }));
}
```

`search_knowledge` will now fan out to Linkding for any topic that lists it in `sources`.

---

## 4. Decide: is it an external source?

If the adapter reaches **off-box**, it must be covered by the sensitivity gate so `high` topics
(health, family) never send data to it. Declare it on the adapter class:

```ts
export class LinkdingAdapter implements Searchable {
  readonly id = 'linkding';
  readonly external = true; // off-box → gated for high-sensitivity topics
  // ...
}
```

`external` is **fail-safe**: the routing gate treats an adapter as external unless it explicitly
declares `external = false`, so an off-box source you forget to flag is gated by default. A purely
local adapter (e.g. one reading files on the NAS) sets `external = false` to stay usable for `high`
topics. When in doubt, leave it unset.

---

## 5. Attach the source to topics

The adapter is wired; now tell topics to use it. No code — just data, via the taxonomy tools:

```jsonc
// create_topic / update_topic argument
{
  "slug": "research",
  "label": "Research",
  "routes_when": "papers, articles, bookmarked reading",
  "sources": {
    "obsidian": { "folder": "Research", "tag": "domain/research" },
    "linkding": { "tags": ["research", "papers"] }   // ← validated by linkdingRouteSchema
  }
}
```

If you give it a malformed slice (e.g. `"tags": "oops"`), the store rejects it with
`Invalid route for adapter 'linkding'` — the adapter's own `routeSchema` enforces the shape.

To make the seed domains carry the new source automatically, optionally add the slice to the
relevant entries in [`src/brain/taxonomy/migrate.ts`](../src/brain/taxonomy/migrate.ts) (`seedTopics` prunes it
on machines where the adapter isn't configured).

---

## 6. Test it

Mirror [`test/adapters-rest.test.ts`](../test/adapters-rest.test.ts): inject a fake `fetch`, assert
the request shape (auth header, query params) and the `KnowledgeHit` mapping. No network needed.

```ts
const adapter = new LinkdingAdapter({ baseUrl: 'http://ld:9090', token: 'tok', fetchImpl });
const hits = await adapter.search('vector db', { tags: ['research'] }, 10);
expect(calls[0]?.auth).toBe('Token tok');
expect(hits[0]?.uri).toMatch(/^https?:\/\//);
```

And — this is the payoff — the **generic-path test** in
[`test/registry.test.ts`](../test/registry.test.ts) already proves that *any* new `Searchable`
registers, validates its routes through the store, and is discoverable via `registry.searchable()`
with zero changes elsewhere. Your adapter rides that same path.

Run `npm run typecheck && npm test`.

---

## Configuring the three built-in sources

For completeness, the existing integrations are configured purely through env (see
[`.env.example`](../.env.example)); the adapter is constructed only when its keys are present.

### Obsidian ([`obsidian.ts`](../src/brain/adapters/obsidian.ts)) — read/write/search
- `OBSIDIAN_API_KEY` — the key shown in the **Local REST API** plugin's settings; the MCP sends it as
  a bearer token. Set it in `.env`.
- `OBSIDIAN_API_URL` — where that plugin listens; defaults to `http://127.0.0.1:27123` (local
  desktop). Set it for a remote / headless node. The adapter also supports the plugin's self-signed
  HTTPS port (`27124`) and trusts the cert when you point it there.
- Requires an Obsidian with the Local REST API plugin enabled and reachable.

### Paperless-ngx ([`paperless.ts`](../src/brain/adapters/paperless.ts)) — search + tag creation
- `PAPERLESS_URL` — e.g. `http://192.168.1.200:30070` (the adapter appends `/api`).
- `PAPERLESS_TOKEN` — `Authorization: Token <…>`; create one in Paperless under your user's tokens.
- `PAPERLESS_PUBLIC_URL` — optional proxy base used to build citation URLs.

### GitHub ([`github.ts`](../src/brain/adapters/github.ts)) — search
- `GITHUB_PAT` — fine-grained, **read-only** on the relevant repos.
- `GITHUB_OWNER` — default owner so a topic can list bare repo names (`"repos": ["my-app"]`).
- `LOCAL_REPOS_ROOT` — optional path to local clones for an offline fallback.

A topic opts into each via its `sources` map: `{ "github": { "repos": ["owner/name"] }, "paperless":
{ "tags": ["finance"], "doc_types": ["invoice"] } }`.

---

## Checklist

- [ ] env keys + availability flag in `config.ts` (and `.env.example`)
- [ ] `src/brain/adapters/<name>.ts` implementing the right capabilities + a strict `routeSchema`, with an
      injectable `fetchImpl`
- [ ] `registry.register(...)` in `server.ts`, gated on availability
- [ ] `external = false` set if it's local (off-box sources are gated by default)
- [ ] topics updated to reference it (and optionally the seed in `migrate.ts`)
- [ ] an adapter test asserting request shape + hit mapping
- [ ] `npm run typecheck && npm test` green
