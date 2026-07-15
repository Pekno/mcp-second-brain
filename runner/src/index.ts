import { loadConfig } from './config.js';
import { log } from './log.js';
import { VaultClient } from './vault.js';
import { ClaudeAuth } from './claude.js';
import { JobScheduler } from './scheduler.js';
import { buildDashboard } from './dashboard.js';
import { instagramBookmarksJob } from './jobs/instagram-bookmarks.js';
import { dailyBriefingJob } from './jobs/daily-briefing.js';

/**
 * brain-runner boot: the stack's LLM-runtime companion to brain-mcp. The MCP server
 * stays LLM-free by design (TDD §14); this container is the "external agentic runtime"
 * that design always assumed — now first-party, scheduled, and observable at :8766.
 */
const cfg = loadConfig();

const vault = new VaultClient(cfg.OBSIDIAN_API_URL, cfg.OBSIDIAN_API_KEY);
const auth = new ClaudeAuth(cfg.STATE_DIR);
const scheduler = new JobScheduler(cfg.STATE_DIR, { url: cfg.NTFY_URL, token: cfg.NTFY_TOKEN });

scheduler.register(instagramBookmarksJob(cfg, vault, auth));
// Job #2 exists only when scheduled — set BRIEFING_TIME (HH:MM) to enable.
if (cfg.BRIEFING_TIME) scheduler.register(dailyBriefingJob(cfg, auth));

const app = buildDashboard(cfg, auth, scheduler);
app.listen(cfg.DASHBOARD_PORT, () => {
  log.info('dashboard listening', { port: cfg.DASHBOARD_PORT });
});

void scheduler.start();
