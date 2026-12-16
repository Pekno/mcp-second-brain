import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { VaultClient } from '../src/vault.js';
import { normalizeTag } from '../src/shared/tags.js';

/**
 * One-off migration (house convention: scripts/, dry-run by default, never a tool):
 * flattens the pre-runner folder-per-reel layout into the flat layout the brain needs
 * (listFolder is non-recursive) and injects the conventions frontmatter.
 *
 *   Bookmarks/Instagram/{date}_{slug}/{base}.md  →  Bookmarks/Instagram/{date}_{slug}.md
 *   Bookmarks/Instagram/{date}_{slug}/{code}.mp4 →  Bookmarks/Instagram/media/{code}.mp4
 *
 * `![[code.mp4]]` embeds resolve by basename, so note bodies need no rewrite.
 *
 * Usage:  OBSIDIAN_API_URL=… OBSIDIAN_API_KEY=… npm run migrate            (dry-run)
 *         OBSIDIAN_API_URL=… OBSIDIAN_API_KEY=… npm run migrate -- --apply
 */

const FOLDER = process.env.VAULT_FOLDER ?? 'Bookmarks/Instagram';
const TOPIC = process.env.TOPIC_SLUG ?? 'projects/bookmarked-instagram-ideas';
const APPLY = process.argv.includes('--apply');

const url = process.env.OBSIDIAN_API_URL;
const key = process.env.OBSIDIAN_API_KEY;
if (!url || !key) {
  console.error('Set OBSIDIAN_API_URL and OBSIDIAN_API_KEY.');
  process.exit(2);
}
const vault = new VaultClient(url, key);

function upgradeFrontmatter(md: string, folderName: string): string {
  const m = md.match(/^---\n([\s\S]*?)\n---\n?/);
  const existing = m ? ((yamlParse(m[1] ?? '') as Record<string, unknown>) ?? {}) : {};
  const body = m ? md.slice(m[0].length) : md;

  const saved =
    typeof existing.saved === 'string' ? existing.saved : (folderName.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? '');
  const oldTags = Array.isArray(existing.tags) ? (existing.tags as string[]) : [];
  const seen = new Set<string>();
  const tags = [...TOPIC.split('/').filter(Boolean), ...oldTags]
    .map(normalizeTag)
    .filter((t) => t !== '' && !seen.has(t) && seen.add(t));

  const upgraded = {
    ...existing,
    domain: [TOPIC],
    type: 'reel',
    status: (existing.status as string) ?? 'active',
    created: (existing.created as string) ?? saved,
    'agent-generated': true,
    tags,
  };
  return `---\n${yamlStringify(upgraded).trimEnd()}\n---\n\n${body.trimStart()}`;
}

const entries = await vault.list(FOLDER);
const reelFolders = entries.filter((e) => e.endsWith('/') && e !== 'media/');
console.log(`${reelFolders.length} reel folder(s) under ${FOLDER}${APPLY ? '' : ' — DRY RUN (pass --apply to execute)'}`);

let migrated = 0;
for (const folder of reelFolders) {
  const name = folder.replace(/\/$/, '');
  const inside = await vault.list(`${FOLDER}/${name}`);
  const notes = inside.filter((f) => f.endsWith('.md'));
  const videos = inside.filter((f) => f.endsWith('.mp4'));
  const others = inside.filter((f) => !notes.includes(f) && !videos.includes(f));
  if (notes.length !== 1 || others.length > 0) {
    console.warn(`SKIP ${name}: expected exactly 1 note (found ${notes.length}) and only mp4s besides it`);
    continue;
  }

  const targetNote = `${FOLDER}/${name}.md`;
  if (await vault.exists(targetNote)) {
    console.warn(`SKIP ${name}: ${targetNote} already exists`);
    continue;
  }

  console.log(`${name}/${notes[0]}  →  ${name}.md   (+${videos.length} mp4 → media/)`);
  if (!APPLY) continue;

  for (const v of videos) {
    const data = await vault.getBinary(`${FOLDER}/${name}/${v}`);
    await vault.putBinary(`${FOLDER}/media/${v}`, data);
  }
  const md = await vault.get(`${FOLDER}/${name}/${notes[0]}`);
  await vault.putNote(targetNote, upgradeFrontmatter(md, name));
  // Delete originals only after the new copies are in place.
  for (const v of videos) await vault.delete(`${FOLDER}/${name}/${v}`);
  await vault.delete(`${FOLDER}/${name}/${notes[0]}`);
  migrated++;
}
console.log(APPLY ? `Done: ${migrated} note(s) migrated.` : 'Dry run complete — nothing changed.');
