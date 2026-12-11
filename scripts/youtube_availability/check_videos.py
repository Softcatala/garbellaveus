#!/usr/bin/env python3
"""Check whether the dataset's source YouTube videos are still available.

For every distinct video in the HF dataset's clips.tsv:

1. oEmbed (default, no key): YouTube's public oEmbed endpoint says whether a
   video is still reachable (200), private or restricted (401/403), or gone
   (404), and which channel owns it. It answers the same for public and
   unlisted videos, so on its own it can't tell those two apart. (Reading the
   watch page would, but YouTube answers this server with a bot check.)
2. YouTube Data API (optional, --api-key or $YOUTUBE_API_KEY): the official
   privacy status (public / unlisted / private), 50 videos per request, so the
   whole dataset costs ~63 requests and a few quota units.

Deliberately slow and sequential for oEmbed (one request every ~2 s with
jitter, long back-off when YouTube pushes back) so we don't get rate-limited.
Resumable: results are appended to out/results.jsonl and already-checked
videos are skipped on the next run. Progress goes to out/check.log.

  python scripts/youtube_availability/check_videos.py             # oEmbed pass (resumes)
  python scripts/youtube_availability/check_videos.py --limit 20  # try a few first
  python scripts/youtube_availability/check_videos.py --api-key K # exact public/unlisted
  python scripts/youtube_availability/check_videos.py --summary   # report only

Statuses: public, unlisted, available (public or unlisted: oEmbed only),
private_or_restricted (private, or embedding disabled), removed, error.
"""
import argparse
import csv
import json
import logging
import random
import re
import sys
import time
import os
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
REF = HERE.parent / "reference"
CLIPS_TSV = REF / ".clips.tsv"  # downloaded by scripts/infer_dialect.py
CLIPS_TSV_URL = "https://huggingface.co/datasets/softcatala/catalan-youtube-speech/resolve/main/clips.tsv"
MATCHES_TSV = REF / "video_town_matches.tsv"  # channel/title as seen in July 2026
OUT = HERE / "out"
RESULTS = OUT / "results.jsonl"
LOG = OUT / "check.log"
SUMMARY = OUT / "summary.md"

DELAY_S = 2.0
JITTER_S = 1.5
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

log = logging.getLogger("yt-availability")


def setup_logging():
    OUT.mkdir(parents=True, exist_ok=True)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
    for h in (logging.FileHandler(LOG, encoding="utf-8"), logging.StreamHandler(sys.stdout)):
        h.setFormatter(fmt)
        log.addHandler(h)
    log.setLevel(logging.INFO)


def load_videos():
    if not CLIPS_TSV.exists():
        log.info("downloading clips.tsv (~140 MB)…")
        urllib.request.urlretrieve(CLIPS_TSV_URL, CLIPS_TSV)
    csv.field_size_limit(10**9)
    videos = {}
    with open(CLIPS_TSV, encoding="utf-8") as f:
        for row in csv.DictReader(f, delimiter="\t"):
            m = re.search(r"[?&]v=([\w-]{11})", row["yt_url"] or "")
            if not m:
                continue
            v = videos.setdefault(m.group(1), {"video_id": m.group(1), "clips": 0, "seconds": 0.0})
            v["clips"] += 1
            v["seconds"] += float(row["duration"] or 0)
    known = {}
    if MATCHES_TSV.exists():
        with open(MATCHES_TSV, encoding="utf-8") as f:
            for row in csv.DictReader(f, delimiter="\t"):
                m = re.search(r"v=([\w-]{11})", row["yt_url"])
                if m:
                    known[m.group(1)] = {"channel": row.get("channel") or None, "title": row.get("title") or None}
    for vid, v in videos.items():
        v["known_channel"] = known.get(vid, {}).get("channel")
        v["known_title"] = known.get(vid, {}).get("title")
    return videos


def oembed(video_id):
    url = "https://www.youtube.com/oembed?" + urllib.parse.urlencode(
        {"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"}
    )
    delay = 60
    for _ in range(5):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read())
                return {"status": "available", "http": 200, "channel": data.get("author_name"),
                        "channel_url": data.get("author_url"), "title": data.get("title")}
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                return {"status": "private_or_restricted", "http": e.code}
            if e.code in (400, 404):
                return {"status": "removed", "http": e.code}
            log.warning("HTTP %s for %s; sleeping %ds", e.code, video_id, delay)
        except Exception as e:  # network hiccup
            log.warning("%s for %s; sleeping %ds", type(e).__name__, video_id, delay)
        time.sleep(delay)
        delay = min(delay * 2, 900)
    return {"status": "error", "error": "gave up after retries"}


def api_privacy(video_ids, key):
    """video_id -> {privacy, channel, title} for the videos the API returns.
    Private (not ours) and deleted videos are simply absent."""
    found = {}
    for i in range(0, len(video_ids), 50):
        batch = video_ids[i : i + 50]
        url = "https://www.googleapis.com/youtube/v3/videos?" + urllib.parse.urlencode(
            {"part": "status,snippet", "id": ",".join(batch), "key": key, "maxResults": 50}
        )
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=30) as resp:
            data = json.loads(resp.read())
        for item in data.get("items", []):
            found[item["id"]] = {
                "privacy": item["status"].get("privacyStatus"),
                "channel": item["snippet"].get("channelTitle"),
                "channel_id": item["snippet"].get("channelId"),
                "title": item["snippet"].get("title"),
            }
        log.info("API: %d/%d videos looked up", min(i + 50, len(video_ids)), len(video_ids))
        time.sleep(1)
    return found


def load_results():
    done = {}
    if RESULTS.exists():
        for line in RESULTS.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                done[r["video_id"]] = r  # last line wins
    return done


def run(limit, retry_errors):
    videos = load_videos()
    done = load_results()
    todo = [v for vid, v in videos.items() if vid not in done or (retry_errors and done[vid]["status"] == "error")]
    if limit:
        todo = todo[:limit]
    log.info("%d videos in dataset, %d already checked, %d to check now", len(videos), len(done), len(todo))
    counts = Counter(r["status"] for r in done.values())
    started = time.time()
    with open(RESULTS, "a", encoding="utf-8") as out:
        for i, v in enumerate(todo, 1):
            info = oembed(v["video_id"])
            row = {**v, **info, "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
            out.flush()
            counts[info["status"]] += 1
            if info["status"] != "available" or i % 25 == 0 or i == len(todo):
                eta = (time.time() - started) / i * (len(todo) - i)
                log.info(
                    "[%d/%d] %s %s (%s) | totals %s | ETA %dm",
                    i, len(todo), v["video_id"], info["status"],
                    info.get("channel") or v["known_channel"] or "?",
                    dict(counts), eta // 60,
                )
            time.sleep(DELAY_S + random.uniform(0, JITTER_S))
    summarise()


def run_api(key):
    videos = load_videos()
    done = load_results()
    ids = list(videos)
    log.info("asking the YouTube Data API about %d videos", len(ids))
    found = api_privacy(ids, key)
    with open(RESULTS, "a", encoding="utf-8") as out:
        for vid in ids:
            prev = done.get(vid, {})
            row = {**videos[vid], **prev}
            if vid in found:
                f = found[vid]
                row.update(status=f["privacy"] if f["privacy"] in ("public", "unlisted") else "private_or_restricted",
                           privacy=f["privacy"], channel=f["channel"], channel_id=f["channel_id"], title=f["title"])
            elif prev.get("status") in (None, "available", "error"):
                # Absent from the API: private or deleted. oEmbed (if run) tells which.
                row["status"] = "private_or_restricted" if prev.get("http") in (401, 403) else "removed" if prev.get("http") in (400, 404) else "private_or_removed"
            row["api_checked_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
    summarise()


def summarise():
    videos = load_videos()
    results = load_results()
    by_status = defaultdict(list)
    for vid, r in results.items():
        by_status[r["status"]].append(r)
    total_v = len(results)
    hours = lambda rs: sum(r["seconds"] for r in rs) / 3600
    clips = lambda rs: sum(r["clips"] for r in rs)

    lines = [f"# YouTube availability of source videos", "",
             f"Checked {total_v} of {len(videos)} videos.", "",
             "| Status | Videos | Clips | Hours |", "|---|---:|---:|---:|"]
    for status in ["public", "unlisted", "available", "private_or_restricted", "private_or_removed", "removed", "error"]:
        rs = by_status.get(status, [])
        if rs:
            lines.append(f"| {status} | {len(rs)} | {clips(rs)} | {hours(rs):.1f} |")

    not_public = [r for r in results.values() if r["status"] not in ("public", "available", "error")]
    channel_of = lambda r: r.get("channel") or r.get("known_channel") or "(unknown channel)"
    all_by_channel = Counter(channel_of(r) for r in results.values())
    np_by_channel = defaultdict(list)
    for r in not_public:
        np_by_channel[channel_of(r)].append(r)
    lines += ["", f"## Not available (or unlisted), by channel ({len(not_public)} videos, {len(np_by_channel)} channels)", "",
              "| Channel | Not available | of its videos | Statuses | Clips | Hours |", "|---|---:|---:|---|---:|---:|"]
    for ch, rs in sorted(np_by_channel.items(), key=lambda kv: -len(kv[1])):
        st = ", ".join(f"{k} {n}" for k, n in Counter(r["status"] for r in rs).most_common())
        lines.append(f"| {ch} | {len(rs)} | {all_by_channel[ch]} | {st} | {clips(rs)} | {hours(rs):.1f} |")

    SUMMARY.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))
    log.info("summary written to %s", SUMMARY)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit", type=int, default=0, help="check at most N videos this run")
    ap.add_argument("--retry-errors", action="store_true", help="re-check videos whose last result was an error")
    ap.add_argument("--summary", action="store_true", help="only print the summary of results so far")
    ap.add_argument("--api-key", default=os.environ.get("YOUTUBE_API_KEY"), help="YouTube Data API key: exact public/unlisted status")
    args = ap.parse_args()
    setup_logging()
    if args.summary:
        summarise()
    elif args.api_key:
        run_api(args.api_key)
    else:
        run(args.limit, args.retry_errors)
