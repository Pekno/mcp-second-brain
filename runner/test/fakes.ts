import type { VaultClient } from '../src/vault.js';

/** A vault that lists `files` per folder, reads `notes` by path, and records the binaries a job uploads (notes go through the brain). */
export function fakeVault(files: Record<string, string[]> = {}, notes: Record<string, string> = {}) {
  const binaries: string[] = [];
  const vault = {
    async list(folder: string) {
      return files[folder] ?? [];
    },
    async get(p: string) {
      return notes[p] ?? '';
    },
    async getBinary() {
      return new Uint8Array([1]);
    },
    async putBinary(p: string) {
      binaries.push(p);
    },
  } as unknown as VaultClient;
  return { vault, binaries };
}

/**
 * A brain /mcp over an injected fetch: records every tool call; create_note can fail, or say the
 * note exists. `read` is what get_note answers, by path; `topicTags` the topic's own tags.
 */
export function fakeBrain(opts: { createNote?: 'fail' | 'exists'; read?: Record<string, { frontmatter: Record<string, unknown>; body: string }>; topicTags?: string[] } = {}) {
  const calls: Array<{ name: string; args: Record<string, any> }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { params } = JSON.parse(String(init.body)) as { params: { name: string; arguments: Record<string, unknown> } };
    calls.push({ name: params.name, args: params.arguments });
    const reply = (structuredContent: unknown, isError = false) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError, structuredContent } }));
    if (params.name === 'describe_topic') return reply({ tags: opts.topicTags ?? [] });
    if (params.name === 'get_note') {
      const note = opts.read?.[String(params.arguments.path)];
      return note ? reply({ path: params.arguments.path, ...note }) : reply({ code: 'not_found', message: 'no such note' }, true);
    }
    if (params.name === 'list_topics') return reply({ topics: [] });
    if (params.name !== 'create_note') return reply({});
    if (opts.createNote === 'fail') return new Response('bad gateway', { status: 502 });
    if (opts.createNote === 'exists') return reply({ code: 'target_exists', message: 'A note already exists' }, true);
    return reply({ path: `Bookmarks/Instagram/${params.arguments.title}.md` });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, notes: () => calls.filter((c) => c.name === 'create_note') };
}

/** What the summarizer answers when the test does not care. */
export const SUMMARY = '**A thing.**\n\n## Ideas & actions\n\n- Try it\n\n## Category\n\ndev-tools\n\n## Tags\n\n#one #two #three';
