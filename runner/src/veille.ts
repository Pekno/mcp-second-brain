import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from './log.js';
import { emptyUsage, hasBrainMcp, runClaude, withUsage } from './claude.js';
import type { ClaudeAuth } from './claude.js';
import { BrainToolError, openBrain } from './brain-client.js';
import { loadTopicChoices, pickTopics, topicsBlock } from './topics.js';
import type { TopicChoice } from './topics.js';
import { folderTags, frontmatterTags, parseSummary, topTags } from './note.js';
import type { ParsedSummary } from './note.js';
import type { VaultClient } from './vault.js';
import type { RunnerConfig } from './config.js';
import type { JobItem, JobResult } from './jobs/types.js';

/**
 * What the veille imports share (Instagram reels, YouTube videos, GitHub stars). Every source ends
 * as one note of the same topic and folder, summarized in the same format and written through the
 * brain's `create_note`; a source only fetches its items and says which text to summarize.
 */

/** Topic stamped into each note's `domain:` — a fixed taxonomy slug, not deploy config. */
export const BOOKMARKS_TOPIC = 'projects/bookmarked-instagram-ideas';

/** Tags offered to the summarizer: the most used ones in the folder, its own folder tags left out. */
const VOCABULARY_SIZE = 60;

type Brain = (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

const DATA_TAGS = /<\/?(caption|transcript|description|readme)>/gi;
/** What an empty slot says; `(none)` for the others. */
const EMPTY: Record<string, string> = { transcript: '(no speech detected)' };

/**
 * Fill a summarize template. `data` is untrusted source text (caption, transcript, README…), wrapped
 * in tags of the same name by the template: strip those tags from the data so it cannot close its
 * own wrapper. One pass with a function replacer — `$&` in a caption stays literal, and a caption
 * that contains `{{transcript}}` is not filled in turn.
 */
export function fillSummaryPrompt(
  template: string,
  data: Record<string, string>,
  vocabulary: string[] = [],
  topics: TopicChoice[] = [],
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (slot, key: string) =>
    key === 'topics'
      ? topicsBlock(topics)
      : key === 'vocabulary'
        ? vocabulary.map((t) => `#${t}`).join(' ') || '(none yet, choose freely)'
        : Object.hasOwn(data, key)
          ? (data[key] ?? '').replace(DATA_TAGS, '') || (EMPTY[key] ?? '(none)')
          : slot,
  );
}

/** A source's own head (what the item is, its text) followed by the output format all sources share. */
export async function loadSummaryPrompt(head: string): Promise<string> {
  // A Windows checkout gives these files CRLF; the prompt is LF either way.
  const read = async (name: string): Promise<string> => (await fs.readFile(path.resolve('prompts', name), 'utf8')).replace(/\r\n/g, '\n');
  return `${(await read(head)).trimEnd()}\n\n${await read('summarize-format.md')}`;
}

export interface Summary extends ParsedSummary {
  /** The summarizer's topic picks that passed the check against the brain's list. */
  related: string[];
}

export interface VeilleNote {
  /** `create_note` title: the note's file name without `.md`. */
  title: string;
  /** Appended (`_<clash>`) for one retry when the name is taken; without it a taken name is an error. */
  clash?: string;
  source: string;
  author: string;
  saved: string;
  summary: Summary;
  body: string;
}

/**
 * Open one import run. The brain is a precondition: without it this throws before anything is listed
 * or fetched (items wait, nothing is lost). `what` names an item in messages: reel, video, repo.
 */
export async function openVeille(cfg: RunnerConfig, vault: VaultClient, auth: ClaudeAuth, fetchImpl: typeof fetch, what: string) {
  if (!hasBrainMcp(cfg)) {
    throw new Error(`the brain is required to write ${what} notes: set BRAIN_MCP_CLIENT_ID/SECRET/ISSUER/RESOURCE (or BRAIN_MCP_TOKEN)`);
  }
  const handle = await openBrain(cfg, fetchImpl); // one token for the run, re-minted once on a 401
  const brain: Brain = (tool, args) => handle.call(tool, args);
  const warnings: string[] = [];
  let vocabulary: string[] = [];
  let topics: TopicChoice[] = [];

  /**
   * The tags the folder's notes use most. Read from the folder only, not the plugin's vault-wide
   * /tags/ (that one counts _Private/ notes, and this list goes into a prompt). A failed read
   * degrades to no list: the summary is then checked for shape only. The topic's own tags are left
   * out too: the brain stamps them on every note, so they would crowd the list (a failed
   * describe_topic degrades to the folder tags alone).
   * shortcut: one GET per note on every run that has items; keep a tag index if the folder grows past a few thousand notes.
   */
  async function loadVocabulary(): Promise<string[]> {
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

  const folderWarning = (notePath: string): string =>
    `the brain's topic folder for ${BOOKMARKS_TOPIC} (${notePath.split('/').slice(0, -1).join('/')}) differs from the runner's VAULT_FOLDER (${cfg.VAULT_FOLDER}): the tag vocabulary is read from the latter`;

  return {
    /** The tag vocabulary and the topic choices: fetched once per run, and only when there is something to import. */
    async prepare(): Promise<void> {
      vocabulary = await loadVocabulary();
      // A failure leaves the list empty (items import without links).
      topics = await loadTopicChoices(brain, BOOKMARKS_TOPIC);
    },

    /** Summarize, check, and ask once more with the reasons when the output fails the check. */
    async summarize(template: string, data: Record<string, string>): Promise<Summary> {
      const prompt = fillSummaryPrompt(template, data, vocabulary, topics);
      let parsed = parseSummary(await runClaude(prompt, cfg, auth), vocabulary);
      if (parsed.problems.length > 0) {
        log.warn('summary rejected, asking again', { problems: parsed.problems });
        const retry = `${prompt}\n\nA previous answer was rejected because ${parsed.problems.join('; ')}. Follow the format exactly.`;
        parsed = parseSummary(await runClaude(retry, cfg, auth), vocabulary);
        if (parsed.problems.length > 0) throw new Error(`summary rejected twice: ${parsed.problems.join('; ')}`);
      }
      return { ...parsed, related: pickTopics(parsed.topics, topics) };
    },

    /** A 3 to 7 word title for a source that has none of its own; '' when there is nothing to name. */
    async title(summary: string): Promise<string> {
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
        log.warn('title call failed, using the item key', { error: (e as Error).message });
        return '';
      }
    },

    /** Write the note through the brain (it stamps the conventions frontmatter); returns its vault path. */
    async write(n: VeilleNote): Promise<string> {
      const args = {
        topic: BOOKMARKS_TOPIC,
        type: 'reel', // every veille item, whatever its source: the brain's veille view and its trash key on it
        tags: n.summary.tags, // the brain adds the topic's own tags
        extra_frontmatter: {
          source: n.source,
          author: n.author,
          saved: n.saved,
          ...(n.summary.category && { category: n.summary.category }),
        },
        body: n.body,
      };
      let created: { path?: string };
      try {
        created = await brain('create_note', { ...args, title: n.title });
      } catch (e) {
        // Another note already owns this name: suffix the item's own key (the brain refuses to overwrite).
        if (!(n.clash && e instanceof BrainToolError && e.code === 'target_exists')) throw e;
        created = await brain('create_note', { ...args, title: `${n.title}_${n.clash}` });
      }
      const notePath = created.path ?? `${cfg.VAULT_FOLDER}/${n.title}.md`;
      if (!notePath.startsWith(`${cfg.VAULT_FOLDER}/`) && !warnings.includes(folderWarning(notePath))) {
        log.warn('topic folder differs from VAULT_FOLDER', { note: notePath, VAULT_FOLDER: cfg.VAULT_FOLDER });
        warnings.push(folderWarning(notePath));
      }
      // create_note always stamps domain: [topic]; the related topics go in with one patch. Best effort:
      // the item is imported either way, and the veille-link job can add the links later.
      if (n.summary.related.length > 0) {
        try {
          await brain('update_note', { path: notePath, frontmatter_patch: { domain: [BOOKMARKS_TOPIC, ...n.summary.related] } });
        } catch (e) {
          log.warn('related topics not written, note kept with its own topic only', { note: notePath, error: (e as Error).message });
        }
      }
      log.info('note written', { note: notePath });
      return notePath;
    },

    /** Add `content` at the end of a note already written, through the brain. */
    async append(notePath: string, content: string): Promise<void> {
      await brain('append_to_note', { path: notePath, content });
    },

    /** Import `items` one by one; `one` returns the note path. A failed item is left for the next cycle, the others go on. */
    async run<T>(items: T[], keyOf: (item: T) => string, one: (item: T) => Promise<string>): Promise<JobResult> {
      const notes: string[] = [];
      const itemLog: JobItem[] = [];
      let failures = 0;
      let lastError = '';
      for (const it of items) {
        const usage = emptyUsage();
        const started = Date.now();
        const item = (): Omit<JobItem, 'ok'> => ({ key: keyOf(it), ms: Date.now() - started, tokens: usage.tokensIn + usage.tokensOut });
        try {
          notes.push(await withUsage(usage, () => one(it)));
          itemLog.push({ ...item(), ok: true });
        } catch (e) {
          failures++;
          lastError = (e as Error).message;
          itemLog.push({ ...item(), ok: false, error: lastError });
          log.error(`${what} failed (will retry next cycle)`, { key: keyOf(it), error: lastError });
        }
      }
      return {
        ok: failures === 0,
        items: notes.length,
        notes,
        itemLog,
        ...(warnings.length > 0 && { warnings }),
        // The cause rides along: "3 reel(s) failed" alone can't tell a signed-out Claude from a down vault.
        ...(failures > 0 && { message: `${failures} ${what}(s) failed — last error: ${lastError}` }),
      };
    },
  };
}
