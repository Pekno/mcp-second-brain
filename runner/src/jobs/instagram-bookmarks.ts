import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobItem, JobResult } from './types.js';
import { fetchReels } from '../ig.js';
import type { Reel } from '../ig.js';
import { transcribeVideo } from '../transcribe.js';
import { emptyUsage, runClaude, withUsage } from '../claude.js';
import type { ClaudeAuth } from '../claude.js';
import { composeNote, folderTags, frontmatterTags, noteBasename, parseSummary, topTags } from '../note.js';
import type { ParsedSummary } from '../note.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

/**
 * Job #1: saved Instagram reels → conventions-compliant vault notes.
 * fetch (python/instagrapi) → transcribe (whisper.cpp) → summarize+title (claude -p,
 * subscription) → PUT media + note via the Obsidian REST API.
 *
 * Crash-safety contract (same as the original script): a reel's pk lands in
 * processed.json ONLY after both PUTs succeed — any failure leaves it queued for the
 * next cycle. A reel whose mp4 is already in the vault is never fetched again, whatever
 * processed.json says. The vault layout is flat (`{folder}/{date}_{slug}.md` + `{folder}/media/`)
 * because the server's listFolder is non-recursive.
 */

/** Topic stamped into each note's `domain:` — a fixed taxonomy slug, not deploy config. */
export const BOOKMARKS_TOPIC = 'projects/bookmarked-instagram-ideas';

/**
 * Fill the summarize template. Caption and transcript are untrusted reel text, wrapped in
 * <caption>/<transcript> by the template: strip those tags from the data so it cannot close its
 * own wrapper. One pass with a function replacer — `$&` in a caption stays literal, and a caption
 * that contains `{{transcript}}` is not filled in turn.
 */
export function fillSummaryPrompt(template: string, caption: string, transcript: string, vocabulary: string[] = []): string {
  const data = (s: string): string => s.replace(/<\/?(caption|transcript)>/gi, '');
  return template.replace(/\{\{(caption|transcript|vocabulary)\}\}/g, (_m, key: string) =>
    key === 'caption'
      ? data(caption) || '(none)'
      : key === 'transcript'
        ? data(transcript) || '(no speech detected)'
        : vocabulary.map((t) => `#${t}`).join(' ') || '(none yet, choose freely)',
  );
}

/** Tags offered to the summarizer: the most used ones in the folder, its own folder tags left out. */
const VOCABULARY_SIZE = 60;

export function instagramBookmarksJob(cfg: RunnerConfig, vault: VaultClient, auth: ClaudeAuth): Job {
  const processedFile = path.join(cfg.STATE_DIR, 'processed.json');
  const skipFile = path.join(cfg.STATE_DIR, 'skip.json');
  const pendingFile = path.join(cfg.STATE_DIR, 'pending.json');
  const stagingDir = path.join(cfg.STATE_DIR, 'staging');
  const mediaFolder = `${cfg.VAULT_FOLDER}/media`;

  async function loadPrompt(): Promise<string> {
    return fs.readFile(path.resolve('prompts/summarize.md'), 'utf8');
  }

  async function deriveTitle(summary: string): Promise<string> {
    if (!summary.trim() || summary.toLowerCase().includes('nothing actionable')) return '';
    const prompt =
      'Below are action ideas extracted from a short video. Reply with ONLY a short ' +
      'descriptive title of 3 to 7 words capturing the main idea, suitable for a note ' +
      'title. No quotes, no punctuation, no trailing period, no explanation.\n\n' +
      summary;
    try {
      const out = await runClaude(prompt, cfg, auth, 60_000);
      return (out.split('\n')[0] ?? '').trim();
    } catch (e) {
      log.warn('title call failed, using reel code', { error: (e as Error).message });
      return '';
    }
  }

  /**
   * The tags the folder's notes use most. Read from the folder only, not the plugin's vault-wide
   * /tags/ (that one counts _Private/ notes, and this list goes into a prompt). A failed read
   * degrades to no list: the summary is then checked for shape only.
   * shortcut: one GET per note on every run that has reels; keep a tag index if the folder grows past a few thousand notes.
   */
  async function loadVocabulary(): Promise<string[]> {
    try {
      const notes = (await vault.list(cfg.VAULT_FOLDER)).filter((f) => f.endsWith('.md'));
      const lists: string[][] = [];
      for (const n of notes) lists.push(frontmatterTags(await vault.get(`${cfg.VAULT_FOLDER}/${n}`)));
      return topTags(lists, VOCABULARY_SIZE, folderTags(cfg.VAULT_FOLDER));
    } catch (e) {
      log.warn('tag vocabulary unavailable, summaries checked for shape only', { error: (e as Error).message });
      return [];
    }
  }

  /** Summarize, check, and ask once more with the reasons when the output fails the check. */
  async function summarize(prompt: string, vocabulary: string[]): Promise<ParsedSummary> {
    let parsed = parseSummary(await runClaude(prompt, cfg, auth), vocabulary);
    if (parsed.problems.length === 0) return parsed;
    log.warn('summary rejected, asking again', { problems: parsed.problems });
    const retry = `${prompt}\n\nA previous answer was rejected because ${parsed.problems.join('; ')}. Follow the format exactly.`;
    parsed = parseSummary(await runClaude(retry, cfg, auth), vocabulary);
    if (parsed.problems.length > 0) throw new Error(`summary rejected twice: ${parsed.problems.join('; ')}`);
    return parsed;
  }

  async function processReel(reel: Reel, template: string, pending: Set<string>, vocabulary: string[]): Promise<string> {
    const transcript = await transcribeVideo(reel.file, stagingDir, cfg.MODELS_DIR, cfg.WHISPER_MODEL);
    const { body, tags, category } = await summarize(fillSummaryPrompt(template, reel.caption, transcript, vocabulary), vocabulary);
    const title = await deriveTitle(body);

    const saved = new Date().toISOString().slice(0, 10);
    let base = noteBasename(saved, title, reel.code);
    let notePath = `${cfg.VAULT_FOLDER}/${base}.md`;
    if (await vault.exists(notePath)) {
      // PUT clobbers silently — a different reel already owns this name, suffix the code.
      base = `${base}_${reel.code}`;
      notePath = `${cfg.VAULT_FOLDER}/${base}.md`;
    }

    // Media first: the note links to it, so the link never dangles. media/ is also the import
    // index (see run), so the code stays `pending` until the note has landed too — an mp4 whose
    // note PUT failed must not count as imported, or the reel would be skipped for good.
    pending.add(reel.code);
    await saveJson(pendingFile, [...pending]);
    await vault.putBinary(`${mediaFolder}/${reel.code}.mp4`, await fs.readFile(reel.file));
    await vault.putNote(
      notePath,
      composeNote(
        {
          code: reel.code,
          sourceUrl: `https://www.instagram.com/reel/${reel.code}/`,
          author: reel.author,
          saved,
          title,
          body,
          transcript,
          tags,
          category,
        },
        {
          topicSlug: BOOKMARKS_TOPIC,
          topicTags: folderTags(cfg.VAULT_FOLDER),
        },
      ),
    );
    pending.delete(reel.code);
    await saveJson(pendingFile, [...pending]);
    log.info('note written', { note: notePath });
    return notePath;
  }

  return {
    id: 'instagram-bookmarks',
    description: `saved reels → Obsidian notes · every ${cfg.INTERVAL_MINUTES % 60 === 0 ? `${cfg.INTERVAL_MINUTES / 60}h` : `${cfg.INTERVAL_MINUTES}min`}`,
    intervalMinutes: cfg.INTERVAL_MINUTES,
    jitterMinutes: cfg.JITTER_MINUTES,
    async run(): Promise<JobResult> {
      const template = await loadPrompt();
      await fs.mkdir(stagingDir, { recursive: true });
      const processed = await loadJson<string[]>(processedFile, []);
      // Idempotence: the vault's media folder (one `{code}.mp4` per imported reel) is the durable
      // index. processed.json lives on the state volume, and losing it once re-imported every
      // reel as a second note. A failed listing throws on purpose: without the index, a run
      // could only guess. shortcut: a code left pending AND a lost state volume together leave
      // an mp4 without a note that is skipped for good — add a note check if that ever happens.
      const pending = new Set(await loadJson<string[]>(pendingFile, []));
      const imported = (await vault.list(mediaFolder))
        .filter((f) => f.endsWith('.mp4'))
        .map((f) => f.slice(0, -'.mp4'.length))
        .filter((code) => !pending.has(code));
      await saveJson(skipFile, [...processed, ...imported]); // pks + codes: the helper tests both

      const reels = await fetchReels(cfg, stagingDir, skipFile);
      log.info('reels fetched', { count: reels.length });

      const vocabulary = reels.length > 0 ? await loadVocabulary() : [];
      const done = new Set(processed);
      const notes: string[] = [];
      const itemLog: JobItem[] = [];
      let failures = 0;
      let lastError = '';
      for (const reel of reels) {
        const usage = emptyUsage();
        const started = Date.now();
        const item = (): Omit<JobItem, 'ok'> => ({ key: reel.code, ms: Date.now() - started, tokens: usage.tokensIn + usage.tokensOut });
        try {
          notes.push(await withUsage(usage, () => processReel(reel, template, pending, vocabulary)));
          done.add(reel.pk);
          await saveJson(processedFile, [...done].sort()); // after each success — crash-safe
          itemLog.push({ ...item(), ok: true });
        } catch (e) {
          failures++;
          lastError = (e as Error).message;
          itemLog.push({ ...item(), ok: false, error: lastError });
          log.error('reel failed (will retry next cycle)', { code: reel.code, error: lastError });
        } finally {
          await fs.unlink(reel.file).catch(() => {});
        }
      }
      return {
        ok: failures === 0,
        items: notes.length,
        notes,
        itemLog,
        // The cause rides along: "3 reel(s) failed" alone can't tell a signed-out Claude from a down vault.
        ...(failures > 0 && { message: `${failures} reel(s) failed — last error: ${lastError}` }),
      };
    },
  };
}
