# brain-runner

Scheduled LLM-enrichment jobs for the second brain, plus the auth/status dashboard.
Job #1: **Instagram bookmark summarizer** — saved reels → transcribed → summarized →
notes in the vault, written through the brain's `create_note` (in the topic's folder, + the
mp4 in `media/`, embedded and playable in Obsidian); a YouTube playlist and starred GitHub
repositories feed the same folder ("Other veille sources" below). Job #2: **daily briefing** (below).
Job #3: **investment audit** — the [claude-pea](https://github.com/Pekno/claude-pea) daily
portfolio audit moved in-house, reports delivered to the vault, ledger on `/portfolio`. Plus manual
**vault curation jobs** (personas, learned notes, people profiles, veille links): see below.

## The boundary (read this before adding jobs)

**Shared tags.** `src/shared/tags.ts` is a copy of the
brain's `src/brain/tags.ts`, not source: edit the brain files, then run `npm run sync:runner-shared`
at the repo root (the root test fails on a stale copy).

`brain-mcp` makes **no LLM calls** — that is a hard design rule (TDD §14). The runner is
the "external agentic runtime" that rule always assumed: LLM work happens *here*, results
land in the vault (or go through MCP tools), and the server stays pure data plumbing.
Don't blur it in the other direction either — the runner writes only to its own topic
folders and never grows server-ish responsibilities (routing, taxonomy, gates).

Pipeline: `helpers/ig_fetch.py` (instagrapi; Node's instagram-private-api is unmaintained and a
real account-ban risk) → ffmpeg + whisper (`helpers/whisper_transcribe.py`: faster-whisper, model
cached in `/models`) →
headless `claude -p` on **subscription billing** → the mp4 is `PUT` to the Obsidian Local
REST API and the note is written through the brain's `create_note` (the brain stamps the
frontmatter). **The brain is required** (`BRAIN_MCP_*`): a run without it fails before fetching
anything, and while the brain is down imports simply wait. A reel's pk enters `processed.json`
only after the mp4 PUT and `create_note` both succeed — failures retry next cycle, nothing is lost.

## One-time setup

1. **Register the topics** (any MCP client — data only, no deploy). The runner stamps reel
   notes with `projects/bookmarked-instagram-ideas` and audit reports with
   `finance/investissement/audits` (constants in the jobs, not env). Each topic routes its
   obsidian folder: `Bookmarks/Instagram` and `Finance/Investments`.

2. **Sign in on the Jobs screen** — at `https://<brain-host>/ui/jobs`, where the web container
   proxies the runner behind the `/ui` OIDC sign-in (needs `RUNNER_URL` on brain-mcp — the compose
   file defaults it; unscoped sessions only, TLS comes with the brain's proxy). The runner
   publishes no port of its own and renders no pages, so this proxy is the ONLY way in — no password.
   Credential endpoints refuse plain HTTP unless `ALLOW_INSECURE_AUTH=true` — use that only
   for a first boot while brain-mcp is still plain-HTTP LAN, then unset:
   - **Claude** — "Sign in with Claude" → authorize on claude.ai → paste the one code
     Anthropic displays (their OAuth registers only localhost redirects, so the container
     can never catch the callback; that single paste is inherent). The token exchange uses
     the community-known PKCE flow; verified live 2026-07-15 — it returns a short-lived
     access token + refresh token, and the runner auto-refreshes before each run. If
     Anthropic ever changes the flow, the always-works escape hatch is `claude setup-token`
     on any machine and pasting the (portable, ~1-year) token into the fallback field.
     **Never set `ANTHROPIC_API_KEY`** — that would flip billing from subscription to paid API.
   - **Instagram** — real login form proxied to instagrapi; 2FA/challenge codes round-trip
     through the page. The password travels stdin-only to the helper, is never persisted
     or logged; only `session.json` (cookies + device fingerprint) lands in `/state`.
     Fallback: paste a `sessionid` cookie. Tip: to reuse your existing device fingerprint
     (fewer challenges), copy your old `session.json` into the `runner-state` volume at
     `/state/ig/session.json` before first login.

3. **Trigger the first run** from the Jobs screen ("Lancer") and follow it there: a running job's
   card shows the last line it logged (whisper reports every 10 % of a file), and the log button
   next to "Lancer" opens the lines of the current run, or of the last one. That log is kept in
   memory (the newest 500 lines of one run per job, gone when the container restarts); `docker logs`
   has everything.

## Migrating pre-runner notes

The old script wrote folder-per-reel; the brain needs the flat layout (`list_notes` uses a
non-recursive folder listing). One-off script, dry-run by default:

```
cd runner
OBSIDIAN_API_URL=… OBSIDIAN_API_KEY=… npm run migrate            # inspect the plan
OBSIDIAN_API_URL=… OBSIDIAN_API_KEY=… npm run migrate -- --apply
```

## Job #2: daily briefing (enriched recap)

Set `BRIEFING_TIME` (HH:MM, container-local) to schedule it. At that time, Claude connects
to brain-mcp over MCP (`BRAIN_MCP_URL`, client_credentials via `BRAIN_MCP_CLIENT_ID`/`_SECRET`),
walks the agenda with
the brain's own tools (`get_agenda` → `get_note`/`get_related`), and the runner pushes the
French recap to `NTFY_URL`. Without URL + token the job runs **dormant** (reports "dormant —
set …", never alerts). Token guidance: create a dedicated client in your IdP for the runner
and grant it an `mcp:access:<topic-root>` scope — required (no scope, no access) and it bounds
what the recap sees.
If your IdP only issues short-lived tokens, say so — the job can grow a client-credentials
refresh, it just isn't built until needed. This supersedes brain-mcp's factual ntfy
digest: with `BRIEFING_TIME` set, brain-mcp drops its "Agenda du" push by default but keeps its
per-item reminders at each timed item's `HH:MM` (the briefing can't schedule those).
`DIGEST_SUMMARY=true` on brain-mcp brings the summary back.

## Job #3: investment audit (claude-pea, in-house)

Set `INVEST_TIME` (HH:MM, container-local — 19:30 fits after Euronext close) to schedule
it; weekends skip automatically. Each run, Claude starts from the quotes the poller (job
#4) pre-collected into `portfolio.json`, gathers the rest **itself** with
WebSearch/WebFetch (news from the `news_rss` feeds, Reddit hot topics — those tools ride
Anthropic's infra, which is why the container IP doesn't get 403'd; it re-fetches a quote
only when the pre-collected one is missing or stale), analyzes it all against the
portfolio, and writes the dated report into the vault through the brain's `create_note` (topic
`finance/investissement/audits` — register it via `create_topic` first, like the bookmarks topic;
a same-day re-run replaces the day's report via `update_note`). The brain is required: without
`BRAIN_MCP_*` (or a refused token) the run fails up front, before the Claude run is spent.

With the brain's MCP credentials set (`BRAIN_MCP_CLIENT_ID`/`_SECRET`/`_ISSUER`/`_RESOURCE` — the
runner mints a fresh client_credentials token per run, since a pasted access token expires within
the hour), the run gets `lookup_instrument` and
`upsert_instrument` over MCP (watchlist-only writes — ledger writes stay human-gated), so a
verified new piste is **registered** rather than left as a copy-paste block in the report.
Each watchlist line carries its own memory in `watch_notes` — thesis, entry condition,
introduction price, a `review_by` deadline and a `confidence` level (high / medium / low, the
audit's read of the thesis, shown on the piste card) — written via `upsert_instrument`'s
`watch_note` and read back on the line in `portfolio.json`. That's what turns a piste into a
tracked one: every audit restates its price move and what the day's news said about it, and
once `review_by` passes the agent must conclude enter / extend / drop instead of re-arguing
the thesis forever. The same minted token writes the report.

The portfolio itself lives in the runner's SQLite DB (`/state/runner.db`) and is managed on
the web app's **Portfolio** screen (`/ui/portfolio`): instruments, buy/sell transactions (quantity + PRU are
*derived* from the ledger — PRU is the weighted-average buy price incl. fees), the investor
profile JSON, and a value-over-time chart fed by the quote snapshots the poller keeps fresh.

Instruments are filed under **accounts** — envelopes (PEA, CTO, assurance vie, PER, …) each
carrying their own value, net invested and P&L, and each its own line on the chart. Every line is
shadowed by a dashed **invested** baseline: when both step up together it's money in, when the solid
line pulls away from the dashed one it's performance — otherwise a versement and a rally look
identical. The x axis is built from ledger dates as well as snapshot dates (a trade row carries the
unit price of its own day), so the curve starts at the first operation rather than at the day quote
polling began. An
account stores no apports figure: net money in is derived from its own ledger (Σ buys − Σ sells,
so a versement is buys, a withdrawal is sells, an arbitrage nets to zero). Nothing to refresh,
nothing to go stale. A row where no money crossed the envelope — a management fee taken in units, a
reinvested coupon or dividend, an arbitrage leg — is flagged **`internal`**: it still moves quantity
and PRU, but not net money in. With those rows flagged, net money in is the provider's own
"versements" figure and the account P&L bears the fees; left unflagged, a fee reads as a withdrawal
and a coupon as a deposit.

The same fund held in two envelopes is **two instruments** — distinct tickers (`PEA:PSP5`,
`AV:PSP5`), same ISIN and same `yahoo_symbol`, one account each. They genuinely are two positions
with two PRUs, which is how a broker statement reads them too; the poller fetches their shared
symbol once and snapshots both.

Flag an envelope **managed** (gestion pilotée) when the allocation isn't yours. It constrains
*advice* — the audit won't propose line-by-line arbitrages you can't execute — and nothing else:
positions and PRU are derived exactly as anywhere else. A provider's *relevé de situation* lists
every operation since inception (versements, arbitrages, management fees as negative parts), so
loading it as ordinary buys and sells reproduces the provider's own parts and PRM to the cent —
verified against a real insurer relevé in `test/portfolio.test.ts`. `POST /portfolio/tx` takes
`{transactions: [...]}` for exactly that: one all-or-nothing call instead of ~100 round trips.

Pricing an unlisted line, in three steps that degrade one into the next:

1. **Yahoo ISIN search** — most non-listed French UCITS are there under a `0P…F` symbol carrying the
   manager's own NAV (checked to the cent against an insurer statement). Set `yahoo_symbol` and the
   poller does the rest.
2. **Boursorama** when that search comes up empty, which it does for FCPR and institutional clean
   shares: its search maps ISIN → Morningstar id, and `<id>.F` is the Yahoo symbol all along
   (`FR0000000001` → `0P0000DEMO.F`). Scraped, hence last-resort — a layout change costs a lookup,
   never a wrong price.
3. **The ledger** for what is genuinely unquotable — an FCPR whose NAV the manager sets quarterly and
   no data source carries (`FR0000000002` is on neither Yahoo nor Boursorama). The line takes the
   unit price of its own most recent operation, tagged `source: 'ledger'` and dated, so a frozen
   price reads as frozen.

Between a stored quote and a ledger operation the most recent date wins (the quote on the same
day), so a line whose feed stops is taken over by its next operation. A line with no `yahoo_symbol`
ignores stored quotes altogether: clear the symbol of a line whose feed has gone stale and it is
valued off its ledger.
The prompt's continuity step reads previous reports from `/state/invest/reports/`. The job
runs **dormant** until at least one position is held. The DB also persists every job's run
history + produced notes (it replaced `jobs.json`, which is imported once on first boot).

Note: `better-sqlite3` is a native module — a Node major-version bump in the image needs
`npm rebuild` (same caveat as brain-mcp).

## Job #4: quote poller (deterministic — no Claude)

On by default (`QUOTES_INTERVAL_MINUTES`, default 60, `0` disables). Every ~hour it fetches
the latest Yahoo close for each instrument carrying a `yahoo_symbol` (watchlist pistes
included) into the `snapshots` table, so the dashboard's Last price / Value / P&L and the
value chart stay current between audit runs — and the audit agent reads them pre-collected
from `portfolio.json`. Snapshots are stamped with the close's own trading date, so weekend
runs just rewrite Friday's row. Dormant while no instrument has a symbol; if Yahoo blocks
the container IP the run fails (alert after 3 in a row) and prices keep their last date. The
poller is the only writer of `snapshots`: the audit's own quotes serve its report and are not
stored.

## Reel posters

A reel gets its poster at import: one 480 px-wide still cut a third of the way into the video
(ffmpeg/ffprobe), stored as `media/{code}.jpg`; a failed still never fails the reel. The veille
view of the web app shows it. A reel that has none (imported before posters existed, or whose
still failed) gets it from a later run of `instagram-bookmarks`: before fetching, the job cuts the
poster of every `media/{code}.mp4` without a `media/{code}.jpg`, at most 20 a run, and says so in
the run's message. That needs no Instagram session. A video ffmpeg cannot read is remembered in
`STATE_DIR/stills-failed.json` and skipped from then on (delete the file to try again); a vault
refusal ends the pass and records nothing.

## Other veille sources: YouTube and GitHub stars

Two more jobs feed the same topic and folder as the reels, so their notes show on the Veille screen
and get the same trash, related topics and `veille-link` backfill. Each exists only when its key is
set, runs on the reels' cadence and imports at most `SCAN_AMOUNT` (30) items per run. Every veille
note is `type: reel`, whatever its source; the `source` URL says where it comes from.

- **`youtube-bookmarks`** (`YOUTUBE_PLAYLIST`, a URL or an id): the videos and shorts of one playlist,
  public or unlisted, read with yt-dlp, so there is no sign-in (Watch Later and Liked videos cannot
  be read that way: save into a playlist of your own). The video stays on YouTube; the note keeps its
  thumbnail (`media/yt-{id}.jpg`, the import index, as the mp4 is for reels), a link and the
  transcript. The transcript is YouTube's own captions (written ones in the video's language, else
  the automatic ones); a video without any goes through whisper when it lasts 10 minutes or less,
  and is otherwise summarized from its title and description. Captions that YouTube lists but does
  not serve (it answers 429 for hours after too many requests) are another matter: whisper then
  transcribes the video whatever its length, which takes about the video's own length of NAS CPU,
  so a refusal that lasts never locks long videos out. Only if the audio is refused too does the
  video fail, and the next run asks again: a talk is never written down as a video without speech.
  A download that fails writes what yt-dlp did to the job's log (its version, the JavaScript runtime,
  the format it picked), since "HTTP Error 403" alone does not say why. The note keeps the whole transcript.
  One longer than 30,000 characters (about half an hour of speech) is summarized in parts: one
  Claude call takes notes on each part, and the summary is written from those notes, so it covers
  the whole video. yt-dlp is not pinned in the image: YouTube breaks old versions,
  so a failing job usually means "rebuild the image".
- **`github-stars`** (`GITHUB_STARS_USER`): the account's starred repositories, existing ones
  included, newest first. Description, facts and README go to Claude. A note is
  named `{star date}_{owner}--{repo}`, which makes the folder (and its trash) the import index.
  The card's picture is the README's own: an animated demo if one is among its first pictures,
  else the first picture (usually the logo). Only GitHub's file and upload hosts are fetched, never
  with the token, and only a real PNG, JPEG, GIF or WebP is handed to ffmpeg, which stores one
  frame on white as `media/gh-{repo id}.jpg`; the note embeds it. A note imported before that, or
  whose picture could not be fetched, gets it from a later run (appended through the brain), with
  the READMEs that run did not spend on new stars; `github-pictures-done.json` on the state volume lists
  the repos that need no further try (delete it to try them all again). While notes are waiting,
  the run's message says what that pass did: pictures added, repos whose README has none to offer,
  how many are left, and the last error. A repo in trouble (a refused request, a picture ffmpeg
  will not convert) is never recorded as having none: it is asked again on a later run.
  `GITHUB_PAT` (`RUNNER_GITHUB_PAT` in the compose file) is optional: stars are public, the token
  only lifts the API's rate limit of 60 requests an hour per IP.

**A video in which nothing is said.** Many reels and shorts say everything in text written on the
picture, over music. When the transcript holds no real speech (empty, sounds such as `[Music]`,
fewer than 10 words, or less than a word every two seconds: somebody talking says two to four a
second), the import looks at the video: ffmpeg cuts a frame about every 3 seconds (12 at most,
fitted in 1280 px: 720 × 1280 for a vertical video), and one more Claude call reads them and writes
down the on-screen text word for word, plus a line on what is shown. That text is kept in the note
as a `## On screen` section and given to the summary next to the caption. It applies to every reel,
and to a YouTube video of 3 minutes or less (a short), whose picture is then downloaded for the
look (about 720p, H.264 when YouTube has it) and deleted after it.
This is the only veille call that has a tool: `Read`, confined by the CLI's restricted mode to a
folder that holds nothing but the frames, since a frame can show any text. A look that fails
(ffmpeg, Claude) leaves the note summarized from its caption and is a warning on the run; a
download YouTube refuses is only logged. A video with a sung soundtrack counts as speech and is
not looked at. "Réimporter" on an older note's card gives it the same look.

**Doing one note again.** The manual job `veille-reingest` redoes a veille note from its source. It
is started from the note's card in the web app (button "Réimporter", `POST /veille/reingest` with
the note's path), not from the Jobs screen, where a run with nothing asked does nothing. The item is
fetched and summarized as at import: a video's captions from YouTube, a repository's facts and
README from GitHub, a reel's caption from Instagram (one request, with the stored session) and its
speech from the mp4 the vault already holds. The note is rewritten in place through the brain: same
file, `saved` date and `source`; new body, tags and category, and new related topics when the
summary picks some. What was edited by hand in the note's body is lost. The job reads the note
through the brain and refuses one that is not `type: reel` or whose `source` no import wrote. A
failed note shows in the job's run and is not retried: press the button again.

## Vault curation jobs (manual: dry run, then apply)

Four jobs tidy what the vault already holds. Each is a pair: the dry run calls Claude and writes its
proposals to a folder under `STATE_DIR` (readable in the web app: Jobs ▸ Brouillons); the `-apply`
job never calls Claude, it writes the stored proposal through the brain's tools, and only once you
have read it. All of them read through the brain, skip `high` topics entirely, and check every
quote, length and link in code before anything is proposed.

| Dry run → apply | What it does |
|---|---|
| `persona-review` → `persona-review-apply` | Rewrites topic personas that are over 1,200 characters or unreviewed for 180 days into short rules (never longer than before), moves reference facts to a guide note, and lists sentences the notes show to be out of date. |
| `memory-consolidate` → `memory-consolidate-apply` | Writes a topic's `<Label> — learned.md` note (`source: memory`) from its notes, each piece of evidence quoted and checked against the note it cites. A hand edit to a learned note is kept. |
| `people-ingest` → `people-ingest-apply` | Proposes dated facts for the profiles of the `people` topic from the notes of the other topics, each with a quote checked word for word. Claude decides who is who from the context; someone with no profile becomes a candidate, and a candidate with a checked fact is proposed as a new profile. |
| `veille-link` → `veille-link-apply` | Gives older veille notes their related topics (`domain`), as new imports get them, skipping a note whose `domain` changed since the dry run. |


The job framework is generic (`src/jobs/types.ts`: id + cadence + `run()`), and `src/veille.ts`
holds what every veille import shares (prompt format, summary check, `create_note`, the run loop):

1. A fetcher for the source (a CLI behind `execFile` like `youtube.ts`, or plain `fetch`).
2. A job file that calls `openVeille`, gives `summarize` its text (a head prompt in `prompts/`,
   the shared `summarize-format.md` follows it) and `write` its note. Pick an import index that
   lives in the vault and survives the trash.
3. `register()` it in `src/index.ts` behind its env key. No server changes.

## Language

`APP_LANGUAGE` (`en` by default, or `fr`, the same key as the brain and the web app) sets the language
of what the runner has Claude write (veille summaries, briefing, audit, learned notes) and of its push
titles. A topic's own `language`, when set, is what persona review and memory consolidation write that topic in. The summary
headings, category word, slugs and tags stay as specified whatever the language, since
`src/note.ts` parses them.

## Dev

```
cd runner
npm install
npm run typecheck && npm test
npm run dev        # needs OBSIDIAN_API_URL / OBSIDIAN_API_KEY exported
```

Whisper runs through faster-whisper, which picks the CPU's best instruction set when it starts and
uses the CPUs the container is allowed (the compose file's `cpus:`). In the image capped at 2 CPUs,
one minute of speech took 18 s with `small` on a desktop CPU; a NAS is slower. Still too slow?
`WHISPER_MODEL=base` (or `tiny`), or raise `cpus:`. The `ggml-*.bin` file an older image left in
`/models` is no longer read and can be deleted.

The helper hands whisper the audio five minutes at a time (cut where the sound is quietest, so not
inside a word): faster-whisper keeps what it is given in memory, 2.8 GB for a 42-minute video in one
go, and the container has 2 GB. A job that says `whisper failed (killed by SIGKILL, out of memory?)`
was ended by that limit.

## Alerting

Every run outcome that needs you goes to ntfy (same `NTFY_URL` as the digest), with the fix
spelled out first ("Reconnect Claude: dashboard → Claude → Sign in", "Reconnect Instagram…",
"Brain /mcp token refused: check the runner's IdP client…") followed by the redacted error:

- **failed run**: the first failure of a streak (high priority), a failure whose error changed,
  and one reminder at 3 in a row. Then quiet until it recovers, so an hourly job stuck on one
  error is one push, not 24;
- **recovered**: the first OK run after failures (low priority), which confirms a reconnect worked;
- **needs attention**: a run that succeeded degraded (e.g. the brain's topic folder differs from
  the runner's folder setting). Pushed every run, and shown in the Jobs screen's run history.

Tapping an alert opens the Jobs screen: `DASHBOARD_PUBLIC_URL`, or by default
`BRAIN_MCP_RESOURCE`'s origin + `/ui/jobs`. Policy, wording and
the error → fix table live in `src/alerts.ts`.
