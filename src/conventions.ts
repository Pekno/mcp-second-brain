import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/**
 * Frontmatter conventions (TDD §8), enforced on every write so the rules can't be
 * forgotten. The old hand-maintained `Conventions.md` becomes server code here.
 */

export type NoteType = 'note' | 'reference' | 'idea' | 'log' | 'meta';

export interface Frontmatter {
  domain: string[];
  type: NoteType;
  status: string;
  created: string;
  'agent-generated': boolean;
  tags: string[];
  [key: string]: unknown;
}

export interface ParsedNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

const FM_DELIM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Split a markdown document into frontmatter object + body. */
export function parseNote(markdown: string): ParsedNote {
  const match = markdown.match(FM_DELIM);
  if (!match) {
    return { frontmatter: {}, body: markdown };
  }
  const yaml = match[1] ?? '';
  let frontmatter: Record<string, unknown> = {};
  const parsed = parseYaml(yaml) as unknown;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    frontmatter = parsed as Record<string, unknown>;
  }
  const body = markdown.slice(match[0].length);
  return { frontmatter, body };
}

/** Serialize frontmatter + body back into a markdown document. */
export function serializeNote(frontmatter: Record<string, unknown>, body: string): string {
  const yaml = stringifyYaml(frontmatter).trimEnd();
  return `---\n${yaml}\n---\n\n${body.replace(/^\n+/, '')}`;
}

export interface BuildFrontmatterInput {
  domain: string[];
  type?: NoteType;
  status?: string;
  /** ISO date; injected by the caller (no clock access inside pure builder for testability) */
  created: string;
  tags?: string[];
  /** caller-supplied extra fields, merged last but never allowed to drop the required keys */
  extra?: Record<string, unknown>;
}

/** Build the canonical frontmatter applied to every agent write. */
export function buildFrontmatter(input: BuildFrontmatterInput): Frontmatter {
  const { extra = {}, ...rest } = input;
  return {
    ...extra,
    domain: rest.domain,
    type: rest.type ?? 'note',
    status: rest.status ?? 'active',
    created: rest.created,
    tags: rest.tags ?? [],
    'agent-generated': true,
  };
}

/**
 * Validate a frontmatter patch on update. `knownSlug` answers whether a domain
 * slug is a registered topic — writes whose `domain` slug is unknown are rejected.
 */
export function validateDomain(
  domain: unknown,
  knownSlug: (slug: string) => boolean,
): asserts domain is string[] {
  if (!Array.isArray(domain) || domain.length === 0) {
    throw new Error('Frontmatter `domain` must be a non-empty array of topic slugs');
  }
  for (const slug of domain) {
    if (typeof slug !== 'string' || !knownSlug(slug)) {
      throw new Error(`Unknown topic slug in domain: '${String(slug)}'`);
    }
  }
}
