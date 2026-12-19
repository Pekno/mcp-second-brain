#!/usr/bin/env python3
"""
ig_fetch.py — the runner's ONLY Python: Instagram saved-feed access via instagrapi.

Why Python survives in a TypeScript container: Node's instagram-private-api has been
unmaintained since 2024 and automating a real account with a stale device fingerprint is
how accounts get checkpointed. instagrapi is actively maintained (sessionid login, device
persistence, challenge handling), so it stays — as a thin subprocess with a JSON contract.

Contract (stdout is protocol-only; all logging goes to stderr):

  fetch  --state DIR --out DIR [--skip FILE] [--max N] [--max-pages N]
      Downloads up to N new saved reels' mp4s into OUT and prints a JSON array:
        [{"pk": str, "code": str, "caption": str, "author": str,
          "taken_at": iso8601, "file": abs_path}]
      Reels listed in the --skip JSON file (array of pk strings and/or reel codes) are
      passed over BEFORE download — codes let the vault's media folder act as the index.
      The TS side owns "processed" state; this helper is stateless about done-ness.

  login  --state DIR
      Guided sign-in driven over stdin/stdout JSON lines (one object per line):
        in:  {"username": "...", "password": "..."}   or {"sessionid": "..."}
        out: {"status": "code_required", "kind": "2fa" | "challenge"}   (maybe)
        in:  {"code": "123456"}
        out: {"status": "ok", "username": "..."}  or  {"status": "error", "message": "..."}
      The password arrives on stdin (never argv/env), is used for the login call only,
      and is NEVER written to disk or logged. Only session.json is persisted.

  check  --state DIR
      Validates the persisted session: {"ok": true, "username": "..."} or {"ok": false}.

  info   --state DIR --code CODE
      One reel's caption, by its shortcode: {"caption": str}. For re-importing a note, whose
      video is already in the vault. Nothing is downloaded.

Exit codes: 0 ok, 1 protocol/login failure, 2 no usable session for fetch/check/info.
"""

import argparse
import datetime as dt
import json
import logging
import random
import sys
import time
from pathlib import Path

import requests
from instagrapi import Client
from instagrapi.exceptions import TwoFactorRequired

logging.basicConfig(stream=sys.stderr, level=logging.INFO,
                    format="%(asctime)s %(levelname)-7s %(message)s", datefmt="%H:%M:%S")
log = logging.getLogger("ig_fetch")

DL_DELAY_MIN, DL_DELAY_MAX, DL_ATTEMPTS = 3.0, 8.0, 4


def emit(obj: dict) -> None:
    print(json.dumps(obj), flush=True)


def read_line() -> dict:
    line = sys.stdin.readline()
    if not line:
        raise EOFError("stdin closed")
    return json.loads(line)


def session_path(state_dir: Path) -> Path:
    return state_dir / "session.json"


def make_client(state_dir: Path) -> Client:
    cl = Client()
    cl.delay_range = [2, 5]  # be polite: random 2-5s between private requests
    sess = session_path(state_dir)
    if sess.exists():
        cl.load_settings(sess)
    return cl


def load_session(state_dir: Path) -> tuple[Client, str] | None:
    """Reuse the persisted session; None when absent or dead. Keeps the device fingerprint
    even when the cookies are stale so a later re-login replays from the same 'phone'."""
    sess = session_path(state_dir)
    if not sess.exists():
        return None
    cl = make_client(state_dir)
    try:
        info = cl.account_info()  # cheap, quiet validation endpoint
        return cl, info.username or ""
    except Exception as e:
        log.warning("saved session invalid (%s)", type(e).__name__)
        return None


def persist(cl: Client, state_dir: Path) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    cl.dump_settings(session_path(state_dir))


# ---------------------------------------------------------------- login mode
def cmd_login(state_dir: Path) -> int:
    try:
        creds = read_line()
    except (EOFError, json.JSONDecodeError) as e:
        emit({"status": "error", "message": f"bad credentials payload: {e}"})
        return 1

    cl = make_client(state_dir)  # reuses device fingerprint from any old session.json

    def ask_code(kind: str) -> str:
        emit({"status": "code_required", "kind": kind})
        return str(read_line().get("code", "")).strip()

    # instagrapi invokes this when Instagram throws a "was this you?" challenge.
    cl.challenge_code_handler = lambda username, choice: ask_code("challenge")

    try:
        if creds.get("sessionid"):
            cl.login_by_sessionid(str(creds["sessionid"]).strip())
        else:
            username = str(creds.get("username", "")).strip()
            password = str(creds.get("password", ""))
            if not (username and password):
                emit({"status": "error", "message": "username and password (or sessionid) required"})
                return 1
            try:
                cl.login(username, password)
            except TwoFactorRequired:
                cl.login(username, password, verification_code=ask_code("2fa"))
            finally:
                del password  # in-memory only; never persisted, never logged
        persist(cl, state_dir)
        emit({"status": "ok", "username": cl.username or ""})
        return 0
    except Exception as e:
        emit({"status": "error", "message": f"{type(e).__name__}: {e}"})
        return 1


# ---------------------------------------------------------------- check mode
def cmd_check(state_dir: Path) -> int:
    loaded = load_session(state_dir)
    if loaded is None:
        emit({"ok": False})
        return 2
    emit({"ok": True, "username": loaded[1]})
    return 0


# ---------------------------------------------------------------- info mode
def cmd_info(state_dir: Path, code: str) -> int:
    loaded = load_session(state_dir)
    if loaded is None:
        log.error("no valid Instagram session — sign in via the dashboard")
        return 2
    cl = loaded[0]
    # media_pk_from_code decodes the shortcode locally; media_info is the one request.
    m = cl.media_info(cl.media_pk_from_code(code))
    emit({"caption": m.caption_text or ""})
    return 0


# ---------------------------------------------------------------- fetch mode
def download_video(url: str, dest: Path) -> None:
    """Stream the reel mp4, honoring the CDN's 429 backoff (port of the original)."""
    backoff = max(DL_DELAY_MAX, 5.0)
    for attempt in range(1, DL_ATTEMPTS + 1):
        try:
            with requests.get(url, stream=True, timeout=60) as r:
                if r.status_code == 429 and attempt < DL_ATTEMPTS:
                    wait = float(r.headers.get("Retry-After", backoff))
                    log.warning("CDN 429 (attempt %d/%d), backing off %.0fs", attempt, DL_ATTEMPTS, wait)
                    time.sleep(wait)
                    backoff *= 2
                    continue
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(chunk_size=1 << 16):
                        f.write(chunk)
            return
        except requests.RequestException as e:
            if attempt >= DL_ATTEMPTS:
                raise
            log.warning("download error (%s), retrying in %.0fs", e, backoff)
            time.sleep(backoff)
            backoff *= 2


def fetch_new_reels(cl: Client, skip: set, want: int, max_pages: int) -> list:
    """Page the saved feed newest→oldest past already-processed reels (original logic)."""
    reels, max_id = [], ""
    for page in range(1, max_pages + 1):
        chunk, max_id = cl.collection_medias_v1_chunk("ALL_MEDIA_AUTO_COLLECTION", max_id=max_id)
        for m in chunk:
            if (m.media_type == 2 and m.product_type in ("clips", "")
                    and str(m.pk) not in skip and m.code not in skip):
                reels.append(m)
                if len(reels) >= want:
                    log.info("collected %d new reel(s) after %d page(s)", len(reels), page)
                    return reels
        if not max_id:
            log.info("end of saved feed after %d page(s); %d new reel(s)", page, len(reels))
            return reels
    log.info("hit max pages (%d); %d new reel(s)", max_pages, len(reels))
    return reels


def cmd_fetch(state_dir: Path, out_dir: Path, skip_file: Path | None, want: int, max_pages: int) -> int:
    skip = set()
    if skip_file and skip_file.exists():
        try:
            skip = set(json.loads(skip_file.read_text() or "[]"))
        except json.JSONDecodeError:
            log.warning("skip file corrupt; treating as empty")

    loaded = load_session(state_dir)
    if loaded is None:
        log.error("no valid Instagram session — sign in via the dashboard")
        emit([])
        return 2
    cl = loaded[0]

    out_dir.mkdir(parents=True, exist_ok=True)
    results = []
    for m in fetch_new_reels(cl, skip, want, max_pages):
        if not m.video_url:
            log.warning("reel %s has no video_url, skipping", m.code)
            continue
        dest = out_dir / f"{m.code}.mp4"
        try:
            time.sleep(random.uniform(DL_DELAY_MIN, DL_DELAY_MAX))  # don't hammer the CDN
            download_video(str(m.video_url), dest)
        except Exception as e:
            log.warning("download failed for %s: %s (will retry next run)", m.code, e)
            continue
        results.append({
            "pk": str(m.pk),
            "code": m.code,
            "caption": m.caption_text or "",
            "author": m.user.username if m.user else "unknown",
            "taken_at": m.taken_at.isoformat() if m.taken_at else dt.datetime.now().isoformat(),
            "file": str(dest.resolve()),
        })

    # IG rotates session cookies during a run — re-persist so next run uses fresh tokens.
    try:
        persist(cl, state_dir)
    except Exception as e:
        log.warning("could not re-persist session: %s", e)

    emit(results)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("mode", choices=["fetch", "login", "check", "info"])
    ap.add_argument("--state", required=True, type=Path)
    ap.add_argument("--code")
    ap.add_argument("--out", type=Path)
    ap.add_argument("--skip", type=Path)
    ap.add_argument("--max", type=int, default=30)
    ap.add_argument("--max-pages", type=int, default=40)
    args = ap.parse_args()
    args.state.mkdir(parents=True, exist_ok=True)

    if args.mode == "login":
        return cmd_login(args.state)
    if args.mode == "check":
        return cmd_check(args.state)
    if args.mode == "info":
        if not args.code:
            ap.error("info requires --code")
        return cmd_info(args.state, args.code)
    if not args.out:
        ap.error("fetch requires --out")
    return cmd_fetch(args.state, args.out, args.skip, args.max, args.max_pages)


if __name__ == "__main__":
    sys.exit(main())
