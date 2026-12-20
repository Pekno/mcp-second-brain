import path from 'node:path';
import { loadConfig } from './config.js';
import { log } from './log.js';
import { VaultClient, vaultFetch } from './vault.js';
import { ClaudeAuth, hasBrainMcp } from './claude.js';
import { RunnerDb } from './db.js';
import { JobScheduler } from './scheduler.js';
import { dashboardUrl } from './alerts.js';
import { buildDashboard } from './dashboard.js';
import { loadJson } from './jobs/types.js';
import type { JobStatus } from './jobs/types.js';
import { instagramBookmarksJob } from './jobs/instagram-bookmarks.js';
import { youtubeBookmarksJob } from './jobs/youtube-bookmarks.js';
import { githubStarsJob } from './jobs/github-stars.js';
import { dailyBriefingJob } from './jobs/daily-briefing.js';
import { investmentAuditJob } from './jobs/investment-audit.js';
import { quotesJob } from './jobs/quotes.js';
import { memoryConsolidateJobs } from './jobs/memory-consolidate.js';
import { personaReviewJobs } from './jobs/persona-review.js';
import { veilleLinkJobs } from './jobs/veille-link.js';
import { peopleIngestJobs } from './jobs/people-ingest.js';
import { veilleReingestJob } from './jobs/veille-reingest.js';

/**
 * brain-runner boot: the stack's LLM-runtime companion to brain-mcp. The MCP server
 * stays LLM-free by design (TDD §14); this container is the "external agentic runtime"
 * that design always assumed — now first-party, scheduled, and observable via the
 * web app's Jobs and Portfolio screens (the web container proxies /ui/runner/; the runner publishes no port of its own).
 */
const cfg = loadConfig();

const vault = new VaultClient(cfg.OBSIDIAN_API_URL, cfg.OBSIDIAN_API_KEY, vaultFetch(cfg.OBSIDIAN_CERT_SHA256 || undefined));
const auth = new ClaudeAuth(cfg.STATE_DIR);
const db = new RunnerDb(path.join(cfg.STATE_DIR, 'runner.db'));
// One-time: carry the legacy jobs.json history into the DB (no-op once job_runs has rows).
db.importLegacyStatus(await loadJson<Record<string, JobStatus>>(path.join(cfg.STATE_DIR, 'jobs.json'), {}));
const scheduler = new JobScheduler(db, { url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN, dashboardUrl: dashboardUrl(cfg) });

const instagram = instagramBookmarksJob(cfg, vault, auth);
const youtube = youtubeBookmarksJob(cfg, vault, auth);
const github = githubStarsJob(cfg, vault, auth);
scheduler.register(instagram);
// The other veille sources are scheduled only when configured (a playlist, a GitHub account).
if (cfg.YOUTUBE_PLAYLIST) scheduler.register(youtube);
if (cfg.GITHUB_STARS_USER) scheduler.register(github);
// A card's "Réimporter" button: any veille note, whichever of the three imports is scheduled.
const reingest = veilleReingestJob(cfg, vault, auth, [instagram, youtube, github]);
scheduler.register(reingest);
// Jobs #2/#3 exist only when scheduled — set their HH:MM env to enable.
if (cfg.BRIEFING_TIME) scheduler.register(dailyBriefingJob(cfg, auth));
if (cfg.INVEST_TIME) scheduler.register(investmentAuditJob(cfg, vault, auth, db));
// Memory consolidation (dry run + apply): manual only, and only when the brain is reachable.
if (hasBrainMcp(cfg)) for (const job of [...memoryConsolidateJobs(cfg, auth), ...personaReviewJobs(cfg, auth), ...veilleLinkJobs(cfg, auth), ...peopleIngestJobs(cfg, auth)]) scheduler.register(job);
// Job #4 is deterministic (no Claude) and self-dormant without instruments — on unless disabled.
if (cfg.QUOTES_INTERVAL_MINUTES > 0) scheduler.register(quotesJob(cfg, db));

const app = buildDashboard(cfg, auth, scheduler, db, fetch, reingest);
app.listen(cfg.DASHBOARD_PORT, () => {
  log.info('dashboard listening', { port: cfg.DASHBOARD_PORT });
});

void scheduler.start();
