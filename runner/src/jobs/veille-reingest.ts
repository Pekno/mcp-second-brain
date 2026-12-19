import type { Job, JobResult } from './types.js';
import type { ClaudeAuth } from '../claude.js';
import { openVeille } from '../veille.js';
import type { VeilleSource } from '../veille.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

/**
 * One veille note done again from its source, on demand: a veille card's "Réimporter" button
 * (POST /veille/reingest) queues the note's path and triggers this job. The item is fetched and
 * summarized as at import (a long video in parts, its transcript whole) and the note is rewritten
 * in place through the brain: same file, `saved` date and `source`; new body, tags, category and
 * related topics. What was edited by hand in the note's body is lost.
 *
 * The path comes from an HTTP request, so the note is read through the brain, whose path and scope
 * gates apply, and it must be a veille note (`type: reel`) whose `source` one of the import jobs
 * wrote. Nothing is retried: a failed note shows in the run, and the button asks again.
 */
export function veilleReingestJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  sources: VeilleSource[],
  fetchImpl: typeof fetch = fetch,
): Job & { request(notePath: string): void } {
  const queue: string[] = [];
  // Taken one at a time, so a note asked for while a run is working is done by that run.
  const asked: Iterable<string> = {
    *[Symbol.iterator]() {
      for (let p = queue.shift(); p !== undefined; p = queue.shift()) yield p;
    },
  };

  return {
    id: 'veille-reingest',
    description: 'a veille note summarized again from its source · started from its card',
    intervalMinutes: 0,
    jitterMinutes: 0,
    manual: true,
    request(notePath) {
      if (!queue.includes(notePath)) queue.push(notePath);
    },
    async run(): Promise<JobResult> {
      const veille = await openVeille(cfg, vault, auth, fetchImpl, 'note');
      if (queue.length > 0) await veille.prepare();
      return veille.run(asked, (notePath) => notePath, async (notePath) => {
        const note = await veille.read(notePath);
        if (note.frontmatter.type !== 'reel') throw new Error('not a veille note');
        const source = String(note.frontmatter.source ?? '');
        for (const s of sources) {
          const key = s.keyOf(source);
          if (key === undefined) continue;
          const { summary, body } = await s.redo(key, veille, note.body);
          await veille.rewrite(notePath, summary, body);
          return notePath;
        }
        throw new Error(`no import job wrote this note's source (${source.slice(0, 200)})`);
      });
    },
  };
}
