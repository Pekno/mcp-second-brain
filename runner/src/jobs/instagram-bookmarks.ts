import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { loadJson, saveJson } from './types.js';
import type { Job, JobItem, JobResult } from './types.js';
import { fetchReels } from '../ig.js';
import type { Reel } from '../ig.js';
import { transcribeVideo } from '../transcribe.js';
import type { Exec } from '../transcribe.js';
import { cutStill } from '../still.js';
import { emptyUsage, hasBrainMcp, runClaude, withUsage } from '../claude.js';
import { BrainToolError, openBrain } from '../brain-client.js';
import type { ClaudeAuth } from '../claude.js';
import { loadTopicChoices, pickTopics, topicsBlock } from '../topics.js';
import type { TopicChoice } from '../topics.js';
import { folderTags, frontmatterTags, noteBasename, parseSummary, reelBody, topTags } from '../note.js';
import type { ParsedSummary } from '../note.js';
import type { VaultClient } from '../vault.js';
import type { RunnerConfig } from '../config.js';

/**
 * Job #1: saved Instagram reels → conventions-compliant vault notes.
 * fetch (python/instagrapi) → transcribe (whisper.cpp) → summarize+title (claude -p,
 * subscription) → PUT the mp4 via the Obsidian REST API, the note through the brain's `create_note`
 * (the brain stamps the conventions frontmatter). The brain is a precondition: a run without it
 * fails up front, and a reel that fails while the brain is down is retried next cycle.
 *
 * Crash-safety contract (same as the original script): a reel's pk lands in
 * processed.json ONLY after the mp4 PUT and `create_note` both succeed — any failure leaves it queued for the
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
export function fillSummaryPrompt(
  template: string,
  caption: string,
  transcript: string,
  vocabulary: string[] = [],
  topics: TopicChoice[] = [],
): string {
  const data = (s: string): string => s.replace(/<\/?(caption|transcript)>/gi, '');
  return template.replace(/\{\{(caption|transcript|vocabulary|topics)\}\}/g, (_m, key: string) =>
    key === 'caption'
      ? data(caption) || '(none)'
      : key === 'transcript'
        ? data(transcript) || '(no speech detected)'
        : key === 'topics'
          ? topicsBlock(topics)
          : vocabulary.map((t) => `#${t}`).join(' ') || '(none yet, choose freely)',
  );
}

/** Tags offered to the summarizer: the most used ones in the folder, its own folder tags left out. */
const VOCABULARY_SIZE = 60;

type Brain = (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export function instagramBookmarksJob(
  cfg: RunnerConfig,
  vault: VaultClient,
  auth: ClaudeAuth,
  fetchImpl: typeof fetch = fetch,
  exec?: Exec,
): Job {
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
   * degrades to no list: the summary is then checked for shape only. The topic's own tags are left
   * out too: the brain stamps them on every note, so they would crowd the list (a failed
   * describe_topic degrades to the folder tags alone).
   * shortcut: one GET per note on every run that has reels; keep a tag index if the folder grows past a few thousand notes.
   */
  async function loadVocabulary(brain: Brain): Promise<string[]> {
    let topicTags: string[] = [];
    try {
      topicTags = ((await brain('describe_topic', { slug: BOOKMARKS_TOPIC })) as { tags?: string[] }).tags ?? [];
    } catch (e) {
      log.warn('topic tags unavailable, vocabulary excludes folder tags only', { error: (e as Error).message });
    }
    try {
      const notes = (await vault.list(cfg.VAULT_FOLDER)).filter((f) => f.endsWith('.md'));
      const lists: string[][] = [];
      for (const n of notes) lists.push(frontmatterTags(await vault.get(`${cfg.VAULT_FOLDER}/${n}`)));
      return topTags(lists, VOCABULARY_SIZE, [...folderTags(cfg.VAULT_FOLDER), ...topicTags]);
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

  const folderWarning = (notePath: string): string =>
    `the brain's topic folder for ${BOOKMARKS_TOPIC} (${notePath.split('/').slice(0, -1).join('/')}) differs from the runner's VAULT_FOLDER (${cfg.VAULT_FOLDER}): the tag vocabulary is read from the latter`;

  async function processReel(reel: Reel, template: string, pending: Set<string>, vocabulary: string[], topics: TopicChoice[], brain: Brain, warnings: string[]): Promise<string> {
    const transcript = await transcribeVideo(reel.file, stagingDir, cfg.MODELS_DIR, cfg.WHISPER_MODEL);
    const { body, tags, category, topics: rawTopics } = await summarize(fillSummaryPrompt(template, reel.caption, transcript, vocabulary, topics), vocabulary);
    const related = pickTopics(rawTopics, topics);
    const title = await deriveTitle(body);

    const saved = new Date().toISOString().slice(0, 10);
    const base = noteBasename(saved, title, reel.code);

    // Media first: the note links to it, so the link never dangles. media/ is also the import
    // index (see run), so the code stays `pending` until the note has landed too — an mp4 whose
    // note PUT failed must not count as imported, or the reel would be skipped for good.
    pending.add(reel.code);
    await saveJson(pendingFile, [...pending]);
    await vault.putBinary(`${mediaFolder}/${reel.code}.mp4`, await fs.readFile(reel.file));
    // A poster for the veille grid. Best effort: a missing still must never fail (or re-queue) the reel.
    const stillFile = path.join(stagingDir, `${reel.code}.jpg`);
    try {
      await cutStill(reel.file, stillFile, exec);
      await vault.putBinary(`${mediaFolder}/${reel.code}.jpg`, await fs.readFile(stillFile));
    } catch (e) {
      log.warn('still failed, reel imported without a poster', { code: reel.code, error: (e as Error).message });
    } finally {
      await fs.unlink(stillFile).catch(() => {});
    }
    const args = {
      topic: BOOKMARKS_TOPIC,
      type: 'reel',
      tags, // the brain adds the topic's own tags
      extra_frontmatter: {
        source: `https://www.instagram.com/reel/${reel.code}/`,
        author: reel.author,
        saved,
        ...(category && { category }),
      },
      body: reelBody({ code: reel.code, title, body, transcript }),
    };
    let created: { path?: string };
    try {
      created = await brain('create_note', { ...args, title: base });
    } catch (e) {
      // Another reel already owns this name: suffix the code (the brain refuses to overwrite).
      if (!(e instanceof BrainToolError && e.code === 'target_exists')) throw e;
      created = await brain('create_note', { ...args, title: `${base}_${reel.code}` });
    }
    const notePath = created.path ?? `${cfg.VAULT_FOLDER}/${base}.md`;
    if (!notePath.startsWith(`${cfg.VAULT_FOLDER}/`) && !warnings.includes(folderWarning(notePath))) {
      log.warn('topic folder differs from VAULT_FOLDER', { note: notePath, VAULT_FOLDER: cfg.VAULT_FOLDER });
      warnings.push(folderWarning(notePath));
    }
    // create_note always stamps domain: [topic]; the related topics go in with one patch. Best effort:
    // the reel is imported either way, and the veille-link job can add the links later.
    if (related.length > 0) {
      try {
        await brain('update_note', { path: notePath, frontmatter_patch: { domain: [BOOKMARKS_TOPIC, ...related] } });
      } catch (e) {
        log.warn('related topics not written, reel kept with its own topic only', { note: notePath, error: (e as Error).message });
      }
    }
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
      // Before anything is listed or fetched: no brain, no import (reels wait, nothing is lost).
      if (!hasBrainMcp(cfg)) {
        throw new Error('the brain is required to write reel notes: set BRAIN_MCP_CLIENT_ID/SECRET/ISSUER/RESOURCE (or BRAIN_MCP_TOKEN)');
      }
      const handle = await openBrain(cfg, fetchImpl); // one token for the run, re-minted once on a 401
      const brain: Brain = (tool, args) => handle.call(tool, args);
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

      const vocabulary = reels.length > 0 ? await loadVocabulary(brain) : [];
      // Fetched once per run; a failure leaves the list empty (reels import without links).
      const topics = reels.length > 0 ? await loadTopicChoices(brain, BOOKMARKS_TOPIC) : [];
      const done = new Set(processed);
      const warnings: string[] = [];
      const notes: string[] = [];
      const itemLog: JobItem[] = [];
      let failures = 0;
      let lastError = '';
      for (const reel of reels) {
        const usage = emptyUsage();
        const started = Date.now();
        const item = (): Omit<JobItem, 'ok'> => ({ key: reel.code, ms: Date.now() - started, tokens: usage.tokensIn + usage.tokensOut });
        try {
          notes.push(await withUsage(usage, () => processReel(reel, template, pending, vocabulary, topics, brain, warnings)));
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
        ...(warnings.length > 0 && { warnings }),
        // The cause rides along: "3 reel(s) failed" alone can't tell a signed-out Claude from a down vault.
        ...(failures > 0 && { message: `${failures} reel(s) failed — last error: ${lastError}` }),
      };
    },
  };
}
