import { z } from 'zod';
import type { KnowledgeHit, HealthStatus, Searchable } from './types.js';
import type { FetchLike } from './obsidian.js';

/** Per-source slice of a topic record for GitHub routing. */
export const githubRouteSchema = z
  .object({
    repos: z.array(z.string()).default([]),
  })
  .strict();
export type GitHubRoute = z.infer<typeof githubRouteSchema>;

export interface GitHubAdapterOptions {
  token: string;
  /** Default owner for bare repo names ("name" → "owner/name"). */
  owner?: string;
  fetchImpl?: FetchLike;
}

interface CodeSearchItem {
  name: string;
  path: string;
  html_url: string;
  repository?: { full_name?: string };
}

/**
 * GitHub REST adapter (read/gather). Resolves a topic's repo list, code-searches
 * each repo and surfaces READMEs. Endpoints follow https://docs.github.com/en/rest.
 */
export class GitHubAdapter implements Searchable {
  readonly id = 'github';
  readonly external = true;
  readonly routeSchema = githubRouteSchema;

  private readonly token: string;
  private readonly owner?: string;
  private readonly fetchImpl: FetchLike;
  private readonly api = 'https://api.github.com';

  constructor(opts: GitHubAdapterOptions) {
    this.token = opts.token;
    this.owner = opts.owner;
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<Response>);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(`${this.api}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'second-brain-mcp',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  private fullName(repo: string): string {
    return repo.includes('/') ? repo : this.owner ? `${this.owner}/${repo}` : repo;
  }

  async healthcheck(): Promise<HealthStatus> {
    try {
      const res = await this.request('/rate_limit');
      return res.ok ? { ok: true } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  // Always returns a hit so a configured repo is never silently invisible in the drill-down. When the
  // README endpoint fails, the status is the diagnosis: 404 = no README *or* the token can't see this
  // private repo (GitHub hides private-repo existence behind 404, not 403); 403 = rate-limit/blocked.
  private async readme(repo: string): Promise<KnowledgeHit> {
    const res = await this.request(`/repos/${repo}/readme`);
    if (!res.ok) {
      const why =
        res.status === 404
          ? 'no README, or this token lacks access to the private repo'
          : res.status === 403
            ? 'forbidden (rate-limit or blocked)'
            : `GitHub ${res.status}`;
      return {
        source: this.id,
        title: repo,
        excerpt: `(${why})`,
        uri: `https://github.com/${repo}`,
        meta: { repo, kind: 'repo', status: res.status },
      };
    }
    const data = (await res.json()) as { content?: string; html_url?: string };
    const text = data.content ? Buffer.from(data.content, 'base64').toString('utf8') : '';
    return {
      source: this.id,
      title: `${repo} — README`,
      excerpt: text.slice(0, 300).trim() || '(README)',
      uri: data.html_url ?? `https://github.com/${repo}`,
      meta: { repo, kind: 'readme' },
    };
  }

  async search(query: string, route: unknown, limit: number): Promise<KnowledgeHit[]> {
    const { repos } = githubRouteSchema.parse(route ?? { repos: [] });
    const hits: KnowledgeHit[] = [];

    for (const r of repos) {
      const repo = this.fullName(r);

      // README baseline (or a status placeholder so the repo is always represented).
      hits.push(await this.readme(repo));

      // Code search within the repo (only when there's a query).
      if (query) {
        const q = encodeURIComponent(`${query} repo:${repo}`);
        const res = await this.request(`/search/code?q=${q}&per_page=${limit}`);
        if (res.ok) {
          const data = (await res.json()) as { items?: CodeSearchItem[] };
          for (const item of data.items ?? []) {
            hits.push({
              source: this.id,
              title: `${repo}: ${item.path}`,
              excerpt: item.path,
              uri: item.html_url,
              meta: { repo, path: item.path, kind: 'code' },
            });
          }
        }
      }
      if (hits.length >= limit) break;
    }

    return hits.slice(0, limit);
  }
}
